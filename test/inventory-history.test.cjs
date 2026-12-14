const { test } = require('node:test');
const assert = require('node:assert/strict');
const inv = require('../inventory.user.js');

const jan = '4901234567894';
const scanDate = '2026-12-12';
const scanned = { jan, asin: 'B0TEST0001', autoHistoryEligible: true, unitPrice: null,
  purchaseDate: scanDate, scanDateDefault: scanDate };
const norm = (list) => inv.normalizeHistoryCandidates({ candidates: list });

test('仕入値は1出品（販売入数個）あたりなので、1個の金額は 仕入値÷販売入数', () => {
  const c = norm([
    { source: 'shiire', date: '2026-11-01', price: 1000, sellQty: 2, buyQty: 6, jan, row: 3 },
    { source: 'shiire', date: '2026-10-01', price: 700, sellQty: 1, jan, row: 2 },
    { source: 'shiire', date: '2026-09-01', price: 999, sellQty: 0, jan, row: 1 },
    { source: 'receipt', date: '2026-11-02', price: 4500, totalPrice: 4500, orderNo: 'R-9' },
  ]);
  assert.deepEqual(c.map((x) => [x.source, x.price, x.unitPrice]), [
    ['receipt', 4500, 4500], ['shiire', 1000, 500], ['shiire', 700, 700], ['shiire', 999, 999],
  ]);
  // v1.3.0 以前に保存した候補（unitPrice が無い）も1個あたりで扱う
  assert.equal(inv.candidateUnitPrice({ source: 'shiire', price: 1000, sellQty: 2 }), 500);
  assert.equal(inv.candidateUnitPrice({ source: 'receipt', price: 3000, sellQty: 0 }), 3000);
});

test('自動反映はJAN・ASINが一致する仕入れから、スキャン日以前で最新を選ぶ', () => {
  const list = norm([
    { source: 'shiire', date: '2026-12-20', price: 900, jan, row: 9 },
    { source: 'shiire', date: '2026-11-01', price: 1000, sellQty: 2, jan, row: 5 },
    { source: 'shiire', date: '2026-10-01', price: 480, jan, row: 4 },
    { source: 'receipt', date: '2026-12-01', price: 3000, totalPrice: 3000, orderNo: 'R-1' },
  ]);
  const pick = inv.pickAutoHistoryCandidate(scanned, list);
  assert.equal(pick.date, '2026-11-01');
  assert.equal(inv.candidateUnitPrice(pick), 500);
  // スキャン日以前の仕入れが無ければ最新
  const future = norm([{ source: 'shiire', date: '2026-12-20', price: 900, jan, row: 9 }]);
  assert.equal(inv.pickAutoHistoryCandidate(scanned, future).date, '2026-12-20');
  // 領収書だけなら自動反映しない
  const receiptOnly = list.filter((c) => c.source === 'receipt');
  assert.equal(receiptOnly.length, 1);
  assert.equal(inv.pickAutoHistoryCandidate(scanned, receiptOnly), null);
});

test('JAN・ASINが一致しない仕入れ（商品名が似ているだけ）は自動反映しない', () => {
  const manual = { name: 'ニンテンドースイッチ ケース', jan: '', asin: '', autoHistoryEligible: true,
    unitPrice: null, purchaseDate: scanDate, scanDateDefault: scanDate };
  const fuzzy = norm([{ source: 'shiire', date: '2026-11-01', price: 30000, name: 'ニンテンドースイッチ 本体', jan: '4987654321094' }]);
  assert.equal(inv.pickAutoHistoryCandidate(manual, fuzzy), null);
  assert.equal(inv.pickAutoHistoryCandidate(scanned, fuzzy), null);
  // 先頭0の有無が違うJAN、大文字小文字が違うASINは同じ商品
  assert.ok(inv.pickAutoHistoryCandidate(scanned, norm([{ source: 'shiire', date: '2026-11-01', price: 500, jan: '0' + jan }])));
  assert.ok(inv.pickAutoHistoryCandidate(scanned, norm([{ source: 'shiire', date: '2026-11-01', price: 500, asin: 'b0test0001' }])));
  assert.equal(inv.historyIdentityMatch({ jan: '', asin: '' }, { source: 'shiire', jan: '', asin: '' }), false);
});

test('手入力した金額・購入日がある行、反映済みの行には自動反映しない', () => {
  const list = norm([{ source: 'shiire', date: '2026-11-01', price: 500, jan, row: 1 }]);
  assert.ok(inv.pickAutoHistoryCandidate(scanned, list));
  assert.equal(inv.pickAutoHistoryCandidate({ ...scanned, unitPrice: 100 }, list), null);
  assert.equal(inv.pickAutoHistoryCandidate({ ...scanned, purchaseDate: '2026-12-01' }, list), null);
  assert.equal(inv.pickAutoHistoryCandidate({ ...scanned, autoHistoryEligible: false }, list), null);
});

test('実在しない日付は読まない', () => {
  assert.equal(inv.normalizeDateStr('2026-02-31'), '');
  assert.equal(inv.normalizeDateStr('2026/2/29'), '');
  assert.equal(inv.normalizeDateStr('2028/2/29 10:00'), '2028-02-29');
  assert.equal(inv.isIsoDate('2026-01-05'), true);
  assert.equal(inv.isIsoDate('2026/1/5'), false);
  assert.equal(inv.isIsoDate('2026-02-31'), false);
});

test('CSV: 指数表記のJANは理由が分かるエラーにし、タブで始まる商品名は書き出し→読み込みで戻る', () => {
  const preview = inv.prepareCsvImport('商品名,ASIN,JAN,購入日,金額,数量\r\nA,,4.90123E+12,2026/12/1,500,3\r\n', scanDate);
  assert.equal(preview.entries.length, 0);
  assert.equal(preview.invalid, 1);
  assert.match(preview.errors[0], /指数表記/);
  assert.equal(inv.isENotationJan('4.90123e12'), true);
  assert.equal(inv.isENotationJan('4901234567890'), false);
  const back = inv.prepareCsvImport(inv.itemsToCsv([
    { name: '\tタブ', asin: '', jan, purchaseDate: '2026-12-01', unitPrice: 100, quantity: 1 },
  ]), scanDate);
  assert.equal(back.entries[0].name, '\tタブ');
});
