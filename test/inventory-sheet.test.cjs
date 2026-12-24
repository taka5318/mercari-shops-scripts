'use strict';

// inventory-sheet.gs を偽のスプレッドシートで動かす。
// 実物と同じく、先頭の ' は値に残らず、日付の列に入れた yyyy-mm-dd は Date で返る。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'inventory-sheet.gs'), 'utf8');

function store(v) {
  if (typeof v !== 'string') return v;
  if (v[0] === "'") return v.slice(1);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T00:00:00') : v;
}

class Sheet {
  constructor() { this.rows = []; this.max = 1000; }
  getLastRow() { return this.rows.length; }
  getMaxRows() { return this.max; }
  insertRowsAfter(_row, n) { this.max += n; }
  setFrozenRows() {}
  deleteRows(top, n) { this.rows.splice(top - 1, n); }
  getRange(row, col, n) {
    const range = {
      getValues: () => this.rows.slice(row - 1, row - 1 + n).map(r => r.slice()),
      setValues: values => { values.forEach((v, i) => { this.rows[row - 1 + i] = v.map(store); }); return range; },
      setFontWeight: () => range,
      setNumberFormat: () => range,
    };
    return range;
  }
}

function book() {
  const sheets = {};
  const ss = {
    getSheetByName: name => sheets[name] || null,
    insertSheet: name => (sheets[name] = new Sheet()),
    getSpreadsheetTimeZone: () => 'Asia/Tokyo',
    getUrl: () => 'https://docs.google.com/spreadsheets/d/TEST/edit',
  };
  const p = n => String(n).padStart(2, '0');
  const context = {
    module: { exports: {} }, Date,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { formatDate: (d, _tz, f) => {
      const day = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
      return f === 'yyyy-MM-dd' ? day : day + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    } },
    ContentService: { MimeType: { JSON: 'json' },
      createTextOutput: text => ({ text, setMimeType() { return this; } }) },
  };
  vm.runInNewContext(source, context);
  const send = body => {
    const res = JSON.parse(context.module.exports.doPost({
      postData: { contents: JSON.stringify({ action: 'sync', device: 'Windows', ...body }) } }).text);
    assert.equal(res.ok, true, res.error);
    return res;
  };
  const list = () => JSON.parse(context.module.exports.doGet({ parameter: { action: 'list' } }).text);
  // 更新履歴の [操作, 数量, 増減]
  const log = () => sheets['更新履歴'].rows.slice(1).map(r => [r[1], r[8], r[9]]);
  const stock = () => sheets['在庫一覧'].rows.slice(1);
  return { send, log, stock, list };
}

const row = extra => ({ id: '1', name: '=商品', asin: 'B000000001', jan: '4901234567894',
  purchaseDate: '2026-11-01', unitPrice: 500, quantity: 3, priceNote: '', prevQuantity: null, ...extra });

test('normal add, update and delete are logged once each', () => {
  const { send, log, stock } = book();
  send({ upserts: [row()] });
  send({ upserts: [row({ quantity: 5, prevQuantity: 3 })] });
  send({ upserts: [row({ quantity: 5, prevQuantity: 5, unitPrice: 450 })] });
  assert.equal(stock()[0][5], 450);
  send({ deletes: [row({ quantity: 5 })] });
  assert.deepEqual(log(), [['追加', 3, 3], ['更新', 5, 2], ['更新', 5, 0], ['削除', 0, -5]]);
  assert.equal(stock().length, 0);
});

test('resending changes whose response was lost does not log them twice', () => {
  const { send, log, stock } = book();
  send({ upserts: [row()] });
  send({ upserts: [row()] });
  send({ upserts: [row({ quantity: 5, prevQuantity: 3 })] });
  send({ upserts: [row({ quantity: 5, prevQuantity: 3 })] });
  send({ deletes: [row({ quantity: 5 })] });
  send({ deletes: [row({ quantity: 5 })] });
  assert.deepEqual(log(), [['追加', 3, 3], ['更新', 5, 2], ['削除', 0, -5]]);
  assert.equal(stock().length, 0);
});

test('a full resend logs only the real difference from the sheet', () => {
  const { send, log, stock } = book();
  send({ upserts: [row(), row({ id: '2', quantity: 1 })] });
  send({ upserts: [row({ quantity: 4 }), row({ id: '2', quantity: 1 })] });
  assert.deepEqual(log(), [['追加', 3, 3], ['追加', 1, 1], ['更新', 4, 1]]);
  assert.deepEqual(stock().map(r => r[6]), [4, 1]);
});

test('a row deleted by hand in the sheet comes back when the app sends it', () => {
  const { send, stock } = book();
  send({ upserts: [row(), row({ id: '2' })] });
  send({ deletes: [row()] });
  send({ upserts: [row({ quantity: 2, prevQuantity: 3 })] });
  assert.deepEqual(stock().map(r => [r[0], r[6]]), [['2', 3], ['1', 2]]);
});

test('the phone stocktake gets products and quantities, but no price or purchase date', () => {
  const { send, list } = book();
  assert.deepEqual(list().items, []);
  send({ upserts: [row(), row({ id: '2', name: '手入力', jan: '', asin: '', quantity: 0 })] });
  const res = list();
  assert.equal(res.inventorySheet, true);
  assert.deepEqual(res.items, [{ name: '=商品', asin: 'B000000001', jan: '4901234567894', quantity: 3 },
    { name: '手入力', asin: '', jan: '', quantity: 0 }]);
  assert.match(res.updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.doesNotMatch(JSON.stringify(res), /500|2026-11-01/);
});
