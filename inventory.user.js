// ==UserScript==
// @name         棚卸し・在庫管理
// @namespace    https://taka5318.github.io/inventory-scanner/
// @version      1.3.3
// @description  JANバーコードを連続スキャンして数量を蓄積する棚卸し・在庫管理。商品名/ASINと購入履歴（購入日・金額）はASINスキャナーと同じGAS経由で自動取得し、在庫はスプレッドシートへ自動で蓄積します（GAS URLは各自設定）。
// @author       Muse
// @match        https://taka5318.github.io/inventory-scanner/*
// @match        https://taka5318.github.io/inventory-scanner
// @match        https://taka5318.github.io/mercari-shops-scripts/inventory.html*
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_addValueChangeListener
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      raw.githubusercontent.com
// @run-at       document-idle
// ==/UserScript==

(function () {
'use strict';

var VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '1.3.3';
var RAW_URL = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js';
var SHEET_GAS_CODE_URL = 'https://github.com/taka5318/mercari-shops-scripts/blob/main/inventory-sheet.gs';
var KEYS = { items: 'inv.items.v1', cache: 'inv.janCache.v1', gas: 'inv.gasUrl.v1',
  sheetGas: 'inv.sheetGasUrl.v1', sheetLink: 'inv.sheetLink.v1', synced: 'inv.sheetSynced.v1' };
var SHEET_GAS_VERSION = '1.0.1';   // inventory-sheet.gs の最新版。古いデプロイには貼り替えを案内する
var MAX_QTY = 999999;
var MAX_PRICE = 100000000;
var LIST_PAGE_SIZE = 50;
var SYNC_BATCH = 200;        // 1回の送信で扱う行数
var SYNC_DELAY = 2500;       // 連続スキャンをまとめて送るための待ち時間(ms)

// ---------- 純粋ロジック（Nodeテスト対象） ----------

function isValidGtin(code) {
  if (!/^\d+$/.test(code)) return false;
  if ([8, 12, 13, 14].indexOf(code.length) < 0) return false;
  var digits = code.split('').map(Number);
  var check = digits.pop();
  var sum = 0;
  digits.reverse().forEach(function (d, i) { sum += d * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

function normalizeCode(code) {
  var c = String(code || '').trim();
  if (c.length === 12 && isValidGtin(c)) return '0' + c;
  if (c.length === 14 && c.charAt(0) === '0' && isValidGtin(c) && isValidGtin(c.slice(1))) return c.slice(1);
  return c;
}

// 全角数字を半角に（IMEオンのままスキャンされた場合の救済）
function toHalfWidthDigits(s) {
  return String(s || '').replace(/[０-９]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
  });
}

// スキャン入力を検算済みJANにする。駄目なら ''
function toCheckedJan(raw) {
  var code = normalizeCode(toHalfWidthDigits(raw).replace(/[\s\-－]/g, ''));
  return isValidGtin(code) ? code : '';
}

// 生のGAS URLでも、ASINスキャナーの設定用リンク（#gas=... / ?gas=...）でも取り出す
function extractGasUrl(input) {
  var s = String(input || '').trim();
  if (!s) return '';
  var m = s.match(/[#?&]gas=([^&\s]+)/);
  if (m) {
    try { s = decodeURIComponent(m[1]); } catch (e) { s = m[1]; }
  }
  s = s.trim();
  return /^https:\/\/script\.google\.com\//.test(s) ? s : '';
}

function sameLot(a, b) {
  return a.jan && a.jan === b.jan
    && a.purchaseDate === b.purchaseDate
    && (a.unitPrice == null ? null : a.unitPrice) === (b.unitPrice == null ? null : b.unitPrice);
}

// 統合先の空欄の商品名・ASINを埋める。両方そろったら「取得失敗」等の表示を残さない
function fillProduct(target, source) {
  if (target.name && target.asin) return;
  if (!target.name && source.name) target.name = source.name;
  if (!target.asin && source.asin) target.asin = source.asin;
  if (target.name && target.asin) { target.lookupStatus = 'ok'; target.candidates = []; }
}

// 同じロットに加算する。上限を超えるときは元の数量と入力を残す。
function addToItems(items, entry) {
  for (var i = 0; i < items.length; i++) {
    if (sameLot(items[i], entry)) {
      if (items[i].quantity + entry.quantity > MAX_QTY) return { item: items[i], merged: false, overflow: true };
      items[i].quantity += entry.quantity;
      fillProduct(items[i], entry);
      items[i].updatedAt = entry.updatedAt;
      return { item: items[i], merged: true };
    }
  }
  items.unshift(entry);
  return { item: entry, merged: false };
}

// 編集・履歴反映でロットが変わった行を、既存の同一ロット行へ統合する。
// 統合したら統合先の行を、しなければ null を返す
function mergeIntoExistingLot(items, item) {
  for (var i = 0; i < items.length; i++) {
    var other = items[i];
    if (other === item) continue;
    if (sameLot(other, item)) {
      if (other.quantity + item.quantity > MAX_QTY) continue;
      other.quantity += item.quantity;
      fillProduct(other, item);
      other.updatedAt = new Date().toISOString();
      items.splice(items.indexOf(item), 1);
      return other;
    }
  }
  return null;
}

function csvEscape(v) {
  var s = v == null ? '' : String(v);
  // Excelで数式として実行されないよう、先頭の = + - @ は無害化する
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function itemsToCsv(items) {
  var head = ['商品名', 'ASIN', 'JAN', '購入日', '金額', '数量', '合計'];
  var lines = [head.join(',')];
  items.forEach(function (it) {
    var total = it.unitPrice == null ? '' : it.unitPrice * it.quantity;
    lines.push([it.name || '', it.asin || '', it.jan || '', it.purchaseDate || '',
      it.unitPrice == null ? '' : it.unitPrice, it.quantity, total].map(csvEscape).join(','));
  });
  return lines.join('\r\n') + '\r\n';
}

// クォート対応の簡易CSVパース → 行配列。閉じていない引用符は例外
function parseCsv(text) {
  var rows = [], row = [], field = '', inQuotes = false, closedQuote = false;
  var s = String(text || '').replace(/^\uFEFF/, '');
  for (var i = 0; i < s.length; i++) {
    var ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else { inQuotes = false; closedQuote = true; }
      } else field += ch;
    } else if (ch === '"') {
      if (field || closedQuote) throw new Error('CSVの引用符の位置が不正です。');
      inQuotes = true;
    } else if (ch === ',') { row.push(field); field = ''; closedQuote = false; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = ''; closedQuote = false;
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else if (closedQuote) throw new Error('CSVの引用符の後に余分な文字があります。');
    else field += ch;
  }
  if (inQuotes) throw new Error('CSVの引用符が閉じていません');
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

// "¥1,200" "1,200円" 等を数値に。空欄は null、不正は NaN
function parseMoney(s) {
  var t = toHalfWidthDigits(String(s == null ? '' : s)).replace(/[¥￥,\s円]/g, '');
  if (t === '') return null;
  var n = Number(t);
  return isFinite(n) ? n : NaN;
}

// 2026/1/5 や 2026-01-05 10:30 を yyyy-mm-dd に。不正（2026-02-31 のような実在しない日も）は ''
function normalizeDateStr(s) {
  var m = String(s || '').trim().match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (!m) return '';
  var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  var dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return '';
  var p = function (n) { return String(n).padStart(2, '0'); };
  return y + '-' + p(mo) + '-' + p(d);
}

// 日付入力欄（type=date）にそのまま入る yyyy-mm-dd か
function isIsoDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && normalizeDateStr(s) === s;
}

// Excelで開いて保存すると、JANが 4.90123E+12 のような指数表記になり下の桁が消える
function isENotationJan(raw) {
  return /^\d+(\.\d+)?e\+?\d+$/i.test(toHalfWidthDigits(raw).replace(/\s/g, ''));
}

// 在庫を変更せずにCSV全体を検査する。列名がないCSVには書き出し時の列順を使う。
function prepareCsvImport(text, defaultDate) {
  var rows = parseCsv(text);
  var result = { entries: [], quantity: 0, invalid: 0, errors: [] };
  if (!rows.length) return result;
  var aliases = [
    ['商品名', 'name'], ['ASIN', 'asin'], ['JAN', 'jan', 'JANコード'],
    ['購入日', 'purchaseDate'], ['金額', 'unitPrice', '仕入値'], ['数量', 'quantity'],
  ];
  var header = rows[0].map(function (v) { return v.trim(); });
  var columns = aliases.map(function (names) {
    return header.findIndex(function (v) { return names.includes(v); });
  });
  var hasHeader = columns.some(function (i) { return i >= 0; });
  if (!hasHeader) columns = [0, 1, 2, 3, 4, 5];
  for (var i = hasHeader ? 1 : 0; i < rows.length; i++) {
    var row = rows[i];
    // 行を消してExcelで保存すると、カンマだけの行が残ることがある
    if (row.every(function (v) { return !v.trim(); })) continue;
    var read = function (col) { return (row[columns[col]] || '').trim(); };
    // 書き出し時に数式対策で付けた ' を外す（csvEscape と同じ文字。タブ・改行で始まる名前も戻す）
    var name = read(0).replace(/^'([=+\-@\t\r])/, '$1');
    var asin = read(1).toUpperCase();
    var rawJan = read(2), jan = rawJan ? toCheckedJan(rawJan) : '';
    var rawDate = read(3), date = rawDate ? normalizeDateStr(rawDate) : defaultDate;
    var price = parseMoney(read(4));
    var rawQty = toHalfWidthDigits(read(5)).replace(/,/g, '');
    var qty = Number(rawQty);
    var error = '';
    if (hasHeader && row.length > header.length) error = '見出しより列が多くなっています。';
    else if (rawJan && !jan) {
      error = isENotationJan(rawJan)
        ? 'JANが指数表記（' + rawJan + '）です。Excelで保存すると下の桁が消えるため、元のCSVを使うかJAN列を文字列にしてください。'
        : 'JANの検算が合いません。';
    }
    else if (!name && !asin && !jan) error = '商品名・ASIN・JANのいずれかが必要です。';
    else if (!/^\d+$/.test(rawQty) || qty > MAX_QTY) error = '数量は0〜' + MAX_QTY + 'の整数で指定してください。';
    else if (price != null && (!Number.isInteger(price) || price < 0 || price > MAX_PRICE)) error = '金額が不正です。';
    else if (rawDate && (!/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(rawDate)
        || !date || new Date(date + 'T00:00:00Z').getUTCDate() !== Number(date.slice(-2)))) error = '購入日が不正です。';
    if (error) {
      result.invalid++;
      if (result.errors.length < 5) result.errors.push((i + 1) + '件目　' + error);
      continue;
    }
    result.entries.push({ name: name, asin: asin, jan: jan, purchaseDate: date, unitPrice: price, quantity: qty });
    result.quantity += qty;
  }
  return result;
}

function csvLotKey(item) {
  return JSON.stringify([item.jan || '', item.jan ? '' : (item.name || ''), item.jan ? '' : (item.asin || ''),
    item.purchaseDate, item.unitPrice == null ? null : item.unitPrice]);
}

// 保存の成功までは元の配列・行を変更しない。置換では同じロットのIDを引き継ぐ。
function mergeCsvInventory(current, entries, replace) {
  var kept = replace ? [] : current.map(function (item) { return Object.assign({}, item); });
  var front = [], targets = new Map(), originals = new Map();
  if (replace) {
    for (var i = current.length - 1; i >= 0; i--) {
      var oldKey = csvLotKey(current[i]);
      if (!originals.has(oldKey)) originals.set(oldKey, []);
      originals.get(oldKey).push(current[i]);
    }
  } else {
    kept.forEach(function (item) {
      var key = csvLotKey(item);
      if (item.jan && !targets.has(key)) targets.set(key, item);
    });
  }
  entries.forEach(function (entry) {
    var key = csvLotKey(entry);
    var target = entry.jan && targets.get(key);
    if (target) {
      if (target.quantity + entry.quantity > MAX_QTY) throw new Error('JAN ' + entry.jan + ' の合算数量が上限 ' + MAX_QTY + ' を超えます。');
      target.quantity += entry.quantity;
      if (!target.name) target.name = entry.name;
      if (!target.asin) target.asin = entry.asin;
      target.updatedAt = entry.updatedAt;
      return;
    }
    var original = replace && originals.has(key) && originals.get(key).pop();
    var item = Object.assign({}, entry);
    if (original) {
      if (original.name === entry.name && original.asin === entry.asin) {
        item = Object.assign({}, original, { quantity: entry.quantity, autoHistoryEligible: false, updatedAt: entry.updatedAt });
      }
      item.id = original.id;
      item.priceNote = original.priceNote || '';
    }
    front.push(item);
    if (item.jan) targets.set(key, item);
  });
  return front.concat(kept);
}

function compareVersion(a, b) {
  var pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
    var d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// ---------- 購入履歴候補の正規化（純粋ロジック） ----------

// 1個あたりの金額。仕入れシートの仕入値は1出品（販売入数個）あたりなので 仕入値÷販売入数。
// 領収書は注文合計のまま（内訳が無いため）。v1.3.0 以前に保存した候補（unitPrice 無し）にも使う
function candidateUnitPrice(c) {
  if (!c) return 0;
  if (c.unitPrice != null) return Number(c.unitPrice) || 0;
  var price = Number(c.price) || 0;
  var sellQty = Number(c.sellQty) || 0;
  return c.source !== 'receipt' && sellQty > 1 ? Math.round(price / sellQty) : price;
}

// GAS action=history の candidates と、旧 action=sku の matches の両方を同じ形にする
// 候補: {source:'shiire'|'receipt', date, price, unitPrice, buyQty, sellQty, name, mall, shop, orderNo, sku, row}
//   price     … 仕入れは仕入値（1出品＝販売入数個あたり）、領収書は注文合計
//   unitPrice … 1個あたりの金額（candidateUnitPrice）
function normalizeHistoryCandidates(body) {
  var out = [];
  var push = function (c) {
    var date = normalizeDateStr(c.date || c.datetime || '');
    var price = c.source === 'receipt'
      ? (Number(c.totalPrice != null ? c.totalPrice : c.price) || 0)
      : (Number(c.price) || Number(c.actual) || 0);
    var source = c.source === 'receipt' ? 'receipt' : 'shiire';
    var sellQty = Number(c.sellQty) || 0;
    out.push({
      source: source,
      date: date,
      datetime: String(c.datetime || c.date || ''),
      price: price,
      unitPrice: candidateUnitPrice({ source: source, price: price, sellQty: sellQty }),
      buyQty: Number(c.buyQty) || 0,
      sellQty: sellQty,
      name: String(c.name || ''),
      jan: String(c.jan || ''),
      asin: String(c.asin || ''),
      mall: String(c.mall || ''),
      shop: String(c.shop || ''),
      orderNo: String(c.orderNo || ''),
      sku: String(c.sku || ''),
      row: Number(c.row) || 0,
    });
  };
  if (body && Array.isArray(body.candidates)) body.candidates.forEach(push);
  else if (body && Array.isArray(body.matches)) {
    body.matches.forEach(function (m) { push(Object.assign({ source: 'shiire' }, m)); });
  }
  // 重複排除（出所+日付+金額+注文番号/行）
  var seen = {}, deduped = [];
  out.forEach(function (c) {
    var key = [c.source, c.date, c.price, c.orderNo || c.row || c.sku].join('|');
    if (seen[key]) return;
    seen[key] = true;
    deduped.push(c);
  });
  deduped.sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
  return deduped;
}

function janKey(s) { return String(s || '').replace(/\D/g, '').replace(/^0+/, ''); }

// 仕入れ候補が、この行の商品とJANかASINで一致しているか。
// JANもASINも無い行（商品名だけの手入力）には、GASが商品名の似た仕入れを返すので一致とみなさない
function historyIdentityMatch(item, c) {
  if (!item || !c || c.source !== 'shiire') return false;
  var k = janKey(item.jan);
  if (k && janKey(c.jan) === k) return true;
  return !!(item.asin && c.asin
    && String(c.asin).trim().toUpperCase() === String(item.asin).trim().toUpperCase());
}

// 自動反映する購入履歴候補を選ぶ。無ければ null。
// 条件: スキャン時に購入日・金額が既定値のまま（手入力されていない）/
//       仕入れシート由来で、JANかASINがこの行と一致し、金額・日付が有効な候補がある。
// 複数あるときは、スキャン日以前で最も新しい仕入れを選ぶ（無ければ最新）。
// 領収書(Gmail)は注文合計で1個あたりの金額ではないため、自動では選ばない。
// 商品名が似ているだけの仕入れ（別の商品のことがある）も自動では選ばない。
function pickAutoHistoryCandidate(item, candidates) {
  if (!item || !item.autoHistoryEligible) return null;
  if (item.unitPrice != null) return null;
  if (item.purchaseDate !== item.scanDateDefault) return null;
  var usable = (candidates || []).filter(function (c) {
    return historyIdentityMatch(item, c) && candidateUnitPrice(c) > 0 && !!c.date;
  });
  if (!usable.length) return null;
  usable = usable.slice().sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
  var limit = item.scanDateDefault || '';
  for (var i = 0; i < usable.length; i++) {
    if (!limit || usable[i].date <= limit) return usable[i];
  }
  return usable[0];
}

function shouldAutoApplyHistory(item, candidates) {
  return !!pickAutoHistoryCandidate(item, candidates);
}

// ---------- スプシ同期（純粋ロジック） ----------

// スプシへ送る1行分。数量・金額などが変わったかの判定にも使う
function itemToSheetRow(it) {
  return {
    id: String(it.id),
    name: it.name || '',
    asin: it.asin || '',
    jan: it.jan || '',
    purchaseDate: it.purchaseDate || '',
    unitPrice: it.unitPrice == null ? null : it.unitPrice,
    quantity: Number(it.quantity) || 0,
    priceNote: it.priceNote || '',
    updatedAt: it.updatedAt || '',
  };
}

function sheetRowKey(row) {
  return JSON.stringify([row.name, row.asin, row.jan, row.purchaseDate,
    row.unitPrice == null ? null : row.unitPrice, row.quantity, row.priceNote || '']);
}

// 前回スプシへ送った内容(synced: {id: row})との差分。
// この端末で送ったことのない行は消さないので、空の端末から同期してもスプシは消えない
function diffForSync(items, synced) {
  synced = synced || {};
  var upserts = [], deletes = [], seen = {};
  (items || []).forEach(function (it) {
    var row = itemToSheetRow(it);
    if (seen[row.id]) return;
    seen[row.id] = true;
    var prev = synced[row.id];
    if (!prev || sheetRowKey(prev) !== sheetRowKey(row)) {
      upserts.push({ row: row, prevQuantity: prev ? prev.quantity : null });
    }
  });
  Object.keys(synced).forEach(function (id) {
    if (!seen[id]) deletes.push(synced[id]);
  });
  return { upserts: upserts, deletes: deletes };
}

// 差分を1回の送信分に切り出す
function takeSyncBatch(diff, limit) {
  var up = diff.upserts.slice(0, limit);
  var del = diff.deletes.slice(0, Math.max(0, limit - up.length));
  return {
    upserts: up,
    deletes: del,
    payloadUpserts: up.map(function (u) {
      return Object.assign({}, u.row, { prevQuantity: u.prevQuantity });
    }),
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isValidGtin, normalizeCode, toCheckedJan, toHalfWidthDigits, extractGasUrl,
    sameLot, addToItems, mergeIntoExistingLot, itemsToCsv, parseCsv, parseMoney, prepareCsvImport, mergeCsvInventory,
    normalizeDateStr, isIsoDate, isENotationJan, compareVersion, normalizeHistoryCandidates, shouldAutoApplyHistory,
    candidateUnitPrice, historyIdentityMatch, pickAutoHistoryCandidate,
    itemToSheetRow, sheetRowKey, diffForSync, takeSyncBatch };
}
if (typeof document === 'undefined') return;

// ---------- 保存 ----------

var loadWarning = '';
var loadFailed = {};   // 読み込めなかった保存データのキー
function loadJson(key, fallback, validate) {
  var raw = '';
  try { raw = GM_getValue(key, ''); } catch (e) {
    loadFailed[key] = true;
    loadWarning = '保存データを読み込めませんでした。ページを再読み込みしてください。';
    return fallback;
  }
  if (!raw) return fallback;
  try {
    var v = JSON.parse(raw);
    if (validate && !validate(v)) throw new Error('形式が不正');
    return v;
  } catch (e) {
    loadFailed[key] = true;
    // 壊れたデータを黙って上書きしないよう退避しておく
    try { GM_setValue(key + '.corrupt.' + Date.now(), raw); } catch (e2) {}
    loadWarning = '保存データの一部が壊れていたため、退避して空の状態で起動しました。';
    return fallback;
  }
}
var saveWarnedAt = 0;
function saveJson(key, value) {
  try { GM_setValue(key, JSON.stringify(value)); return true; }
  catch (e) {
    var now = Date.now();
    if (now - saveWarnedAt > 10000 && typeof toast === 'function' && els.toast) {
      saveWarnedAt = now;
      toast('保存に失敗しました。容量不足の可能性があります。CSV書き出しでバックアップしてください。');
    }
    return false;
  }
}

var state = {
  items: loadJson(KEYS.items, [], Array.isArray),
  cache: loadJson(KEYS.cache, {}, function (v) { return v && typeof v === 'object' && !Array.isArray(v); }),
  gasUrl: '',
  search: '',
  missingPriceOnly: false,
  listPage: 0,
  editingId: null,
  editDraft: null,
  tokensLeft: null,
  lookupQueue: new Map(),
  lookupJob: null,
  historyQueue: new Map(),
  historyJob: null,
  historyCache: {},   // セッション内キャッシュ: key -> candidates
  idSeq: 0,
  sheetGasUrl: '',    // スプシ連携用GASのURL
  sheetLink: '',      // スプレッドシート本体のURL（ボタン用）
  synced: loadJson(KEYS.synced, {}, function (v) { return v && typeof v === 'object' && !Array.isArray(v); }),
};
// 在庫を読み込めずに空で起動したときは、送信済みの記録も空にする。
// 残したままだと「全行を削除した」とみなし、スプシの在庫一覧まで消してしまう
if (loadFailed[KEYS.items]) {
  state.synced = {};
  try { GM_setValue(KEYS.synced, '{}'); } catch (e) {}
}
try { state.gasUrl = GM_getValue(KEYS.gas, '') || ''; } catch (e) {}
try { state.sheetGasUrl = GM_getValue(KEYS.sheetGas, '') || ''; } catch (e) {}
try { state.sheetLink = GM_getValue(KEYS.sheetLink, '') || ''; } catch (e) {}
state.idSeq = state.items.reduce(function (m, it) { return Math.max(m, it.id || 0); }, 0);
// 取得中状態はキューと一緒に消えるので、起動時に未取得へ戻す
state.items.forEach(function (it) {
  if (it.lookupStatus === 'pending') it.lookupStatus = 'none';
  if (it.historyStatus === 'pending') it.historyStatus = 'none';
  // v1.0.0 のCSV取り込みで入った「2026/1/5」形式の購入日を yyyy-mm-dd にそろえる
  // （そのままだと編集欄に表示できず、同じロットとしても合算されない）
  if (it.purchaseDate && !isIsoDate(it.purchaseDate)) {
    var fixedDate = normalizeDateStr(it.purchaseDate);
    if (fixedDate) it.purchaseDate = fixedDate;
  }
});

var cachedSyncDiff = null;
function inventoryChanged() {
  cachedSyncDiff = null;
  scheduleSync();
}
function persist() {
  saveJson(KEYS.items, state.items);
  inventoryChanged();
}
function persistCache() {
  saveJson(KEYS.cache, state.cache);
}
function cacheProduct(item) {
  if (!item.jan) return;
  var previous = state.cache[item.jan];
  if (previous && previous.name === item.name && previous.asin === item.asin) return;
  state.cache[item.jan] = { name: item.name, asin: item.asin };
  persistCache();
}

// 商品名・ASINの照会結果のキャッシュ（JAN -> {name, asin, at, kind, candidates}）
//   kind: ok（名前とASIN）/ noAsin（名前だけ見つかった）/ candidates（ASINが複数）/ notFound
//   名前だけ・候補一覧は7日、見つからなかった結果は1日だけ再利用し、Keepaの照会（有料トークン）を
//   別ロットのスキャンや起動のたびに繰り返さない。「未取得をまとめて取得」「再取得」は使わずに照会する。
//   kind の無い項目（手入力・候補選択・旧版で保存したもの）は、名前とASINがそろっているときだけ使う
var LOOKUP_SOFT_TTL = 7 * 24 * 3600 * 1000;
var LOOKUP_NEG_TTL = 24 * 3600 * 1000;
function cacheEntry(name, asin) {
  return { name: name || '', asin: asin || '', at: Date.now(),
    kind: asin ? 'ok' : (name ? 'noAsin' : 'notFound') };
}
// 確定済みの商品名・ASINは、名前だけ・候補一覧・見つからない結果で消さない
function rememberLookup(jan, entry) {
  if (!jan) return;
  var prev = state.cache[jan];
  if (prev && prev.name && prev.asin && entry.kind !== 'ok') return;
  if (entry.kind === 'ok' && prev && prev.name === entry.name && prev.asin === entry.asin) return;
  state.cache[jan] = entry;
  persistCache();
}
function persistSynced() {
  cachedSyncDiff = null;
  saveJson(KEYS.synced, state.synced);
}
function persistGas() { try { GM_setValue(KEYS.gas, state.gasUrl); } catch (e) {} }
function persistSheet() {
  try { GM_setValue(KEYS.sheetGas, state.sheetGasUrl); } catch (e) {}
  try { GM_setValue(KEYS.sheetLink, state.sheetLink); } catch (e) {}
}

// IDは再利用しない（削除後に待機中ジョブが別行へ適用される事故防止）
function nextId() {
  state.idSeq = Math.max(Date.now(), state.idSeq + 1);
  return state.idSeq;
}
function todayStr() {
  var d = new Date();
  var p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function yen(n) { return n == null ? '—' : '¥' + Number(n).toLocaleString('ja-JP'); }
function findItem(id) { return state.items.find(function (it) { return it.id === id; }); }

// 別タブでの保存を読み込む（丸ごと上書きで消える事故防止）
if (typeof GM_addValueChangeListener === 'function') {
  try {
    GM_addValueChangeListener(KEYS.items, function (k, oldV, newV, remote) {
      if (!remote) return;
      try {
        var items = JSON.parse(newV || '[]');
        if (!Array.isArray(items)) return;
        state.items = items;
        cachedSyncDiff = null;
        state.idSeq = Math.max(state.idSeq,
          items.reduce(function (m, it) { return Math.max(m, it.id || 0); }, 0));
        render();
        toast('別タブの変更を読み込みました。');
      } catch (e) {}
    });
    GM_addValueChangeListener(KEYS.cache, function (k, oldV, newV, remote) {
      if (!remote) return;
      try { state.cache = JSON.parse(newV || '{}'); } catch (e) {}
    });
    // 別タブが送信済みにした行を二重送信しない
    GM_addValueChangeListener(KEYS.synced, function (k, oldV, newV, remote) {
      if (!remote) return;
      try {
        var v = JSON.parse(newV || '{}');
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          state.synced = v;
          cachedSyncDiff = null;
          renderSyncStatus();
        }
      } catch (e) {}
    });
    GM_addValueChangeListener(KEYS.sheetLink, function (k, oldV, newV, remote) {
      if (!remote) return;
      state.sheetLink = newV || '';
      renderSyncStatus();
    });
    GM_addValueChangeListener(KEYS.sheetGas, function (k, oldV, newV, remote) {
      if (!remote) return;
      state.sheetGasUrl = newV || '';
      renderSyncStatus();
    });
  } catch (e) {}
}

// ---------- DOMヘルパー ----------

function h(tag, attrs) {
  var el = document.createElement(tag);
  attrs = attrs || {};
  Object.keys(attrs).forEach(function (k) {
    if (k === 'class') el.className = attrs[k];
    else if (k === 'text') el.textContent = attrs[k];
    else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), attrs[k]);
    else el.setAttribute(k, attrs[k]);
  });
  for (var i = 2; i < arguments.length; i++) {
    var c = arguments[i];
    if (c == null) continue;
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

// ---------- GAS通信（GM_xmlhttpRequestでCORS回避） ----------

// opts: {params, body, timeout, badResponse}。body があれば POST（text/plain でJSON送信）
function gasRequest(baseUrl, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    if (!baseUrl) { reject(new Error('GAS URLが未設定です')); return; }
    var url = baseUrl;
    if (opts.params) {
      url += (baseUrl.indexOf('?') >= 0 ? '&' : '?') + new URLSearchParams(opts.params).toString();
    }
    var req = {
      method: opts.body ? 'POST' : 'GET', url: url, timeout: opts.timeout || 30000,
      onload: function (res) {
        if (res.status < 200 || res.status >= 300) { reject(new Error('GAS HTTP ' + res.status)); return; }
        var body;
        try { body = JSON.parse(res.responseText); }
        catch (e) { reject(new Error(opts.badResponse || 'GASの応答が不正です')); return; }
        if (!body || typeof body !== 'object' || !body.ok) {
          reject(new Error((body && body.error) || 'GASで取得に失敗しました'));
          return;
        }
        resolve(body);
      },
      onerror: function () { reject(new Error('GASに接続できませんでした')); },
      ontimeout: function () { reject(new Error('GASがタイムアウトしました')); },
      onabort: function () { reject(new Error('GAS通信が中断されました')); },
    };
    if (opts.body) {
      // GASのdoPostはtext/plainで受けるとプリフライト無しで e.postData.contents に入る
      req.headers = { 'Content-Type': 'text/plain;charset=utf-8' };
      req.data = JSON.stringify(opts.body);
    }
    GM_xmlhttpRequest(req);
  });
}

function gasGet(params) {
  return gasRequest(state.gasUrl, { params: params });
}

var SHEET_BAD_RESPONSE = 'スプシ連携GASの応答が不正です（デプロイの「アクセスできるユーザー」が「全員」か確認してください）';

// ---------- 商品名/ASIN取得 ----------

// 起動時などにキャッシュが一度に当たっても、在庫を保存するのはまとめて1回。
var lookupSavePending = false;
function saveLookupChanges() {
  requestRender();
  if (lookupSavePending) return;
  lookupSavePending = true;
  Promise.resolve().then(function () {
    lookupSavePending = false;
    persist();
  });
}

// 同じ行はキュー内に1件だけ保持し、手動の再取得指定は通常の追加で消さない。
function enqueueRow(queue, id, force) {
  queue.set(id, !!force || queue.get(id) === true);
}

function nextQueuedRow(queue, canQuery) {
  for (var entry of queue) {
    var id = entry[0];
    queue.delete(id);
    var item = findItem(id);
    if (item && canQuery(item)) return { id: id, item: item, force: entry[1] };
  }
  return null;
}

// キャッシュを空欄だけに反映。照会しなくてよい状態になったら true
//   名前とASINがそろった / 名前だけ見つかった・候補が複数・見つからなかった結果がまだ新しい
function applyCache(item) {
  var c = state.cache[item.jan];
  if (c) {
    if (!item.name && c.name) item.name = c.name;
    if (!item.asin && c.asin) item.asin = c.asin;
  }
  if (item.name && item.asin) {
    item.lookupStatus = 'ok';
    item.candidates = [];
    return true;
  }
  if (!c || !c.at) return false;
  var age = Date.now() - c.at;
  if (c.kind === 'noAsin' && item.name && age < LOOKUP_SOFT_TTL) {
    item.lookupStatus = 'ok';
    item.candidates = [];
    return true;
  }
  if (c.kind === 'candidates' && c.candidates && c.candidates.length && age < LOOKUP_SOFT_TTL) {
    item.candidates = c.candidates.slice();
    item.lookupStatus = 'candidates';
    return true;
  }
  if (c.kind === 'notFound' && age < LOOKUP_NEG_TTL) {
    item.lookupStatus = 'failed';
    return true;
  }
  return false;
}

function queueLookup(item, opts) {
  opts = opts || {};
  if (!item.jan) return;
  if (!opts.force && applyCache(item)) { saveLookupChanges(); return; }
  if (!state.gasUrl) { item.lookupStatus = (item.name && item.asin) ? 'ok' : 'none'; requestRender(); return; }
  if (!opts.force && !opts.retry
      && (item.lookupStatus === 'candidates' || item.lookupStatus === 'failed')) return;
  item.lookupStatus = 'pending';
  requestRender();
  if (state.lookupJob && state.lookupJob.id === item.id && state.lookupJob.jan === item.jan) {
    state.lookupQueue.delete(item.id);
    return;
  }
  enqueueRow(state.lookupQueue, item.id, opts.force);
  pumpQueue();
}

function pumpQueue() {
  if (state.lookupJob) return;
  var job = nextQueuedRow(state.lookupQueue, function (it) { return !!it.jan; });
  if (!job) return;
  job.jan = job.item.jan;
  state.lookupJob = job;
  var done = function () {
    if (state.lookupJob !== job) return;
    state.lookupJob = null;
    var cur = findItem(job.id);
    if (cur && cur.jan === job.jan) saveLookupChanges();
    pumpQueue();
  };
  lookupItem(job).then(done, done);
}

function lookupItem(job) {
  var item = job.item;
  if (!job.force && applyCache(item)) return Promise.resolve();
  var jan = job.jan;
  var nameAtStart = item.name, asinAtStart = item.asin;
  item.lookupStatus = 'pending';
  // 別タブの保存が届くと行オブジェクトが入れ替わる。同じID・JANの現在の行に反映。
  var currentItem = function () {
    var cur = findItem(job.id);
    return state.lookupJob === job && cur && cur.jan === jan ? cur : null;
  };
  // 自動取得は空欄だけを埋める（手入力の商品名・ASINを上書きしない）。
  // 「再取得」のときだけ置き換えるが、取得中に手で直した値は残す
  var applyNameAsin = function (name, asin) {
    if (job.force) {
      if (name && item.name === nameAtStart) item.name = name;
      if (asin && item.asin === asinAtStart) item.asin = asin;
    } else {
      if (name && !item.name) item.name = name;
      if (asin && !item.asin) item.asin = asin;
    }
    // キャッシュには照会で見つかった値を入れる。行に残した商品名は、手入力やJANを直す前の値のことが
    // あり、このJANの正解とは限らない。照会で商品名が無かったときだけ、同じASINの行の商品名で補う
    rememberLookup(jan, cacheEntry(name || (asin && item.asin === asin ? item.name : ''), asin));
  };
  // 使うのは商品名とASINだけ。カート(buybox)・評価(rating)は1件ごとにトークンが増え、
  // 統計(stats)・価格履歴(history)は応答が重くなるだけなので頼まない（1件1トークン）
  return gasGet({ action: 'keepa', domain: '5', history: '0', code: jan })
    .then(function (body) {
      item = currentItem();
      if (!item) return null;
      var data = body.data || {};
      if (typeof data.tokensLeft === 'number') state.tokensLeft = data.tokensLeft;
      var products = (data.products || []).filter(function (p) { return p && p.asin; });
      if (products.length === 1) {
        applyNameAsin(products[0].title || '', products[0].asin);
        item.lookupStatus = 'ok'; item.candidates = [];
        queueHistory(item, false);
        return null;
      }
      if (products.length > 1) {
        var cands = products.map(function (p) { return { asin: p.asin, title: p.title || '' }; });
        rememberLookup(jan, { kind: 'candidates', candidates: cands, at: Date.now() });
        if (item.name !== nameAtStart || item.asin !== asinAtStart) {
          item.lookupStatus = 'ok'; item.candidates = [];
        } else {
          item.candidates = cands;
          item.lookupStatus = 'candidates';
        }
        return null;
      }
      // Keepaに無いJANは商品名検索へ回す
      return gasGet({ action: 'janname', code: jan }).then(function (found) {
        item = currentItem();
        if (!item) return;
        var name = found.name || found.term || '';
        if (/^\d+$/.test(name)) name = '';   // 検索語としてJAN自体が返った場合は商品名にしない
        if (found.asin || name) {
          applyNameAsin(name, found.asin || '');
          item.lookupStatus = 'ok'; item.candidates = [];
          queueHistory(item, false);
        } else {
          rememberLookup(jan, cacheEntry('', ''));
          item.lookupStatus = 'failed';
        }
      });
    })
    .catch(function (e) {
      item = currentItem();
      if (!item) return;
      item.lookupStatus = 'failed';
      toast('取得失敗（JAN ' + jan + '）: ' + e.message);
    });
}

// ---------- 購入履歴参照 ----------

function historyKey(item) {
  return [item.jan || '', item.asin || '', item.name || ''].join('|');
}

function hasHistoryIdentity(item) {
  return !!(item.jan || item.asin || item.name);
}

function queueHistory(item, force) {
  if (!state.gasUrl || !hasHistoryIdentity(item)) return;
  var key = historyKey(item);
  if (!force && item.historyKey === key && item.historyStatus === 'ok') return;
  item.historyStatus = 'pending';
  requestRender();
  if (state.historyJob && state.historyJob.id === item.id && state.historyJob.key === key) {
    state.historyQueue.delete(item.id);
    return;
  }
  if (!force && !state.historyQueue.get(item.id) && state.historyCache[key]) {
    state.historyQueue.delete(item.id);
    applyHistoryCandidates(item, key, state.historyCache[key]);
    return;
  }
  enqueueRow(state.historyQueue, item.id, force);
  pumpHistoryQueue();
}

function pumpHistoryQueue() {
  if (state.historyJob) return;
  var job = nextQueuedRow(state.historyQueue, hasHistoryIdentity);
  if (!job) return;
  // 待っている間に変わった商品情報と、先行する行が取得した履歴を使う。
  job.key = historyKey(job.item);
  state.historyJob = job;
  var done = function () {
    if (state.historyJob !== job) return;
    state.historyJob = null;
    var cur = findItem(job.id);
    if (cur && historyKey(cur) !== job.key && cur.historyStatus === 'pending') {
      queueHistory(cur, false);
    }
    pumpHistoryQueue();
  };
  fetchHistory(job).then(done, done);
}

function fetchHistory(job) {
  var item = job.item;
  if (!job.force && state.historyCache[job.key]) {
    applyHistoryCandidates(item, job.key, state.historyCache[job.key]);
    return Promise.resolve();
  }
  var params = {};
  if (item.jan) params.jan = item.jan;
  if (item.asin) params.asin = item.asin;
  if (item.name) params.name = item.name;
  var currentItem = function () {
    var cur = findItem(job.id);
    return state.historyJob === job && cur && historyKey(cur) === job.key ? cur : null;
  };
  // まず新action=history（仕入れ全行＋領収書=Gmail）。未対応GASは echo を返すので
  // その場合は既存の action=sku（仕入れシート、SKU有りのみ）へフォールバック
  return gasGet(Object.assign({ action: 'history' }, params))
    .then(function (body) {
      if (!currentItem()) return null;
      if (Array.isArray(body.candidates)) return body;
      return gasGet(Object.assign({ action: 'sku' }, params));
    })
    .then(function (body) {
      item = currentItem();
      if (!body || !item) return;
      var candidates = normalizeHistoryCandidates(body);
      state.historyCache[job.key] = candidates;
      applyHistoryCandidates(item, job.key, candidates);
    })
    .catch(function () {
      item = currentItem();
      if (!item) return;
      item.historyStatus = 'failed';
      item.historyKey = job.key;
      saveLookupChanges();
    });
}

function applyHistoryCandidates(item, key, candidates) {
  item.historyKey = key;
  item.historyCandidates = candidates;
  item.historyStatus = 'ok';
  var pick = pickAutoHistoryCandidate(item, candidates);
  if (pick) {
    applyHistoryCandidate(item, pick, true);
  } else {
    saveLookupChanges();
  }
}

function historyCandidateLabel(c) {
  if (c.source === 'receipt') {
    return '[領収書(Gmail)] ' + (c.date || '日付不明') + ' 合計' + yen(c.price)
      + (c.mall ? ' ' + c.mall : '') + (c.shop ? '/' + c.shop : '')
      + (c.orderNo ? ' 注文' + c.orderNo : '') + ' ※注文合計';
  }
  return '[仕入れ] ' + (c.date || '日付不明') + ' ' + yen(candidateUnitPrice(c))
    + (c.sellQty > 1 ? '（1出品' + yen(c.price) + '÷販売入数' + c.sellQty + '）' : '')
    + (c.buyQty ? '（購入入数' + c.buyQty + '）' : '')
    + (c.mall ? ' ' + c.mall : '') + (c.shop ? '/' + c.shop : '')
    + (c.name ? ' ' + c.name : '');
}

function applyHistoryCandidate(item, cand, auto) {
  // 別の候補へ差し替えるときも、取り消しで戻る先は反映前の値のままにする
  var prev = item.historyApplied;
  item.historyApplied = {
    prevDate: prev ? prev.prevDate : item.purchaseDate,
    prevPrice: prev ? prev.prevPrice : item.unitPrice,
    prevNote: prev ? (prev.prevNote || '') : (item.priceNote || ''),
    auto: !!auto,
    label: historyCandidateLabel(cand),
  };
  // 仕入れの仕入値は1出品（販売入数個）あたりなので、1個あたりに直した金額を入れる
  var unit = candidateUnitPrice(cand);
  if (cand.date) item.purchaseDate = cand.date;
  if (unit > 0) item.unitPrice = Math.min(MAX_PRICE, Math.floor(unit));
  item.priceNote = cand.source === 'receipt' ? '領収書の注文合計'
    : (cand.sellQty > 1 ? '仕入値' + yen(cand.price) + '÷販売入数' + cand.sellQty : '');
  item.autoHistoryEligible = false;
  item.updatedAt = new Date().toISOString();
  // 編集中の行は統合しない（編集欄が入力ごと消えるため）。保存・取消のときに統合する
  var merged = state.editingId === item.id ? null : mergeIntoExistingLot(state.items, item);
  if (auto) saveLookupChanges();
  else { persist(); render(); }
  toast((auto ? '購入履歴から自動反映しました: ' : '購入履歴を反映しました: ')
    + historyCandidateLabel(cand) + (merged ? '（同一ロットに合算）' : ''));
}

function revertHistory(item) {
  var applied = item.historyApplied;
  if (!applied) return;
  item.purchaseDate = applied.prevDate;
  item.unitPrice = applied.prevPrice;
  item.priceNote = applied.prevNote || '';
  item.historyApplied = null;
  item.updatedAt = new Date().toISOString();
  mergeIntoExistingLot(state.items, item);
  persist(); render();
  toast('履歴反映を取り消しました。');
}

// ---------- スプシ同期 ----------
// 在庫が変わるたび（persist）に少し待ってから、前回送信分との差分だけをGASへPOSTする。
// 失敗しても差分は消えないので、次の変更・再読み込み・自動再試行で送り直す。

var sync = { timer: null, timerAt: 0, busy: false, failCount: 0, lastAt: null, lastError: '', gasVersion: '' };

function deviceLabel() {
  var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Mac/.test(ua)) return 'Mac';
  return 'ブラウザ';
}

function retryDelay() {
  return Math.min(300000, 15000 * Math.pow(2, Math.max(0, sync.failCount - 1)));
}

// delay省略時は通常の待ち時間。失敗中は再試行の予定を前倒ししない
function scheduleSync(delay) {
  if (!state.sheetGasUrl) return;
  var wait = delay == null ? SYNC_DELAY : delay;
  if (delay == null && sync.failCount > 0) {
    if (sync.timer) return;
    wait = retryDelay();
  }
  clearTimeout(sync.timer);
  sync.timerAt = Date.now() + wait;
  sync.timer = setTimeout(flushSync, wait);
}

function currentSyncDiff() {
  if (!cachedSyncDiff) cachedSyncDiff = diffForSync(state.items, state.synced);
  return cachedSyncDiff;
}

function pendingSyncCount() {
  var d = currentSyncDiff();
  return d.upserts.length + d.deletes.length;
}

function flushSync() {
  clearTimeout(sync.timer);
  sync.timer = null;
  if (!state.sheetGasUrl) { renderSyncStatus(); return; }
  if (sync.busy) { scheduleSync(); return; }
  var diff = currentSyncDiff();
  if (!diff.upserts.length && !diff.deletes.length) { renderSyncStatus(); return; }
  var batch = takeSyncBatch(diff, SYNC_BATCH);
  var urlAtStart = state.sheetGasUrl;
  sync.busy = true;
  renderSyncStatus();
  gasRequest(urlAtStart, {
    body: { action: 'sync', device: deviceLabel(), upserts: batch.payloadUpserts, deletes: batch.deletes },
    timeout: 90000, badResponse: SHEET_BAD_RESPONSE,
  }).then(function (body) {
    if (state.sheetGasUrl !== urlAtStart) return;   // 送信中に連携先が変わった
    batch.upserts.forEach(function (u) { state.synced[u.row.id] = u.row; });
    batch.deletes.forEach(function (r) { delete state.synced[r.id]; });
    persistSynced();
    if (body.sheetUrl) setSheetLink(body.sheetUrl);
    sync.gasVersion = body.version || '';
    sync.failCount = 0;
    sync.lastError = '';
    sync.lastAt = new Date();
  }).catch(function (e) {
    if (state.sheetGasUrl !== urlAtStart) return;
    sync.failCount++;
    sync.lastError = (e && e.message) || '送信に失敗しました';
  }).then(function () {
    sync.busy = false;
    if (sync.lastError) scheduleSync(retryDelay());
    else if (pendingSyncCount()) scheduleSync(300);
    renderSyncStatus();
  });
}

function setSheetLink(url) {
  if (!/^https:\/\/docs\.google\.com\/spreadsheets\//.test(String(url || ''))) return;
  if (state.sheetLink === url) return;
  state.sheetLink = url;
  persistSheet();
  renderSyncStatus();
}

function saveSheetGas() {
  var url = extractGasUrl(els.sheetInput.value);
  if (!url) { toast('スプシ連携GASのURLとして読み取れませんでした。'); return; }
  if (url === state.gasUrl) {
    toast('ASINスキャナーのGASとは別の、スプシ連携用GASのURLを貼り付けてください。');
    return;
  }
  els.sheetSaveBtn.disabled = true;
  els.sheetStatus.textContent = '接続を確認中…';
  gasRequest(url, { params: { action: 'ping' }, timeout: 60000, badResponse: SHEET_BAD_RESPONSE })
    .then(function (body) {
      if (!body.inventorySheet) throw new Error('棚卸しスプシ用のGASではないようです（inventory-sheet.gs をデプロイしたURLか確認してください）');
      if (url !== state.sheetGasUrl) {
        // 連携先が変わったら、新しいスプシへ全件送り直す
        state.synced = {};
        persistSynced();
        state.sheetLink = '';
      }
      state.sheetGasUrl = url;
      sync.gasVersion = body.version || '';
      sync.failCount = 0; sync.lastError = '';
      persistSheet();
      setSheetLink(body.sheetUrl);
      els.sheetInput.value = '';
      toast('スプシ連携を保存しました。在庫を送信します。');
      flushSync();
    })
    .catch(function (e) {
      toast('スプシ連携の確認に失敗しました: ' + e.message);
    })
    .then(function () {
      els.sheetSaveBtn.disabled = false;
      renderSyncStatus();
    });
}

function clearSheetGas() {
  if (!state.sheetGasUrl && !state.sheetLink) return;
  if (!confirm('スプシ連携を解除しますか？（スプレッドシートの中身は消えません）')) return;
  clearTimeout(sync.timer);
  sync.timer = null;
  state.sheetGasUrl = '';
  state.sheetLink = '';
  state.synced = {};
  sync.failCount = 0; sync.lastError = ''; sync.lastAt = null;
  persistSynced();
  persistSheet();
  renderSyncStatus();
  toast('スプシ連携を解除しました。');
}

function syncNow() {
  if (!state.sheetGasUrl) { toast('先にスプシ連携GASのURLを登録してください。'); return; }
  sync.failCount = 0;
  if (!pendingSyncCount()) { toast('スプシは最新です。'); renderSyncStatus(); return; }
  flushSync();
}

// スプシ側で行を消してしまった等のときに、この端末の在庫を全件送り直す（他端末の行は消さない）
function resendAll() {
  if (!state.sheetGasUrl) { toast('先にスプシ連携GASのURLを登録してください。'); return; }
  if (!confirm('この端末の在庫' + state.items.length + '行をスプシへ送り直しますか？')) return;
  // ローカルで既に消した行は、スプシ側の削除が完了するまで差分に残す。
  state.items.forEach(function (it) { delete state.synced[it.id]; });
  persistSynced();
  sync.failCount = 0;
  flushSync();
}

function timeStr(d) {
  var p = function (n) { return String(n).padStart(2, '0'); };
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function renderSyncStatus() {
  if (!els.sheetStatus) return;
  var linked = !!state.sheetLink;
  [els.sheetBtnHeader, els.sheetBtnList].forEach(function (a) {
    if (!a) return;
    a.hidden = !linked;
    if (linked) a.href = state.sheetLink;
  });
  if (!state.sheetGasUrl) {
    els.sheetStatus.textContent = 'スプシ連携は未設定です。設定すると在庫一覧と更新履歴がスプレッドシートへ自動で蓄積されます。';
    els.sheetStatus.className = 'hint';
    return;
  }
  var pending = pendingSyncCount();
  var text;
  if (sync.busy) text = 'スプシへ送信中…（未送信 ' + pending + '件）';
  else if (sync.lastError) {
    text = 'スプシへの送信に失敗: ' + sync.lastError + '（未送信 ' + pending + '件。'
      + (sync.timer ? Math.max(1, Math.round((sync.timerAt - Date.now()) / 1000)) + '秒後に' : '') + '自動で再試行します）';
  } else if (pending) text = 'スプシ連携中。未送信 ' + pending + '件（まもなく自動送信）';
  else text = 'スプシ連携中。すべて反映済み' + (sync.lastAt ? '（最終送信 ' + timeStr(sync.lastAt) + '）' : '');
  if (sync.gasVersion && compareVersion(sync.gasVersion, SHEET_GAS_VERSION) < 0) {
    text += '　※スプシ側のGASが古い版（v' + sync.gasVersion + '）です。下の inventory-sheet.gs の v' + SHEET_GAS_VERSION
      + ' に貼り替え、「デプロイを管理 → 編集 → 新バージョン」で更新してください。';
  }
  els.sheetStatus.textContent = text;
  els.sheetStatus.className = 'hint' + (sync.lastError ? ' sync-error' : '');
}

// ---------- 画面 ----------

var els = {};
var toastTimer = null;
function toast(msg) {
  if (!els.toast) return;
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { els.toast.hidden = true; }, 4000);
}

function buildUi() {
  var style = h('style', { text: [
    '*{box-sizing:border-box}body{margin:0;font-family:-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;background:#f4f5f7;color:#1c1e21}',
    'header{background:#1f3a5f;color:#fff;padding:12px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}',
    'header h1{font-size:18px;margin:0}header .ver{opacity:.8;font-size:12px}',
    'main{max-width:1100px;margin:0 auto;padding:14px}',
    'section{background:#fff;border:1px solid #ddd;border-radius:10px;padding:14px;margin-bottom:14px}',
    'section h2{font-size:14px;margin:0 0 10px;color:#1f3a5f}',
    'label{font-size:12px;color:#555;display:flex;flex-direction:column;gap:4px}',
    'input,select{font-size:16px;padding:8px;border:1px solid #bbb;border-radius:6px}',
    'button{font-size:14px;padding:8px 14px;border:1px solid #1f3a5f;background:#1f3a5f;color:#fff;border-radius:6px;cursor:pointer}',
    'button.sub{background:#fff;color:#1f3a5f}button.danger{background:#fff;color:#b00020;border-color:#b00020}',
    'button.small{padding:4px 8px;font-size:12px}',
    '.row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}',
    '#scan-jan{font-size:22px;flex:1;min-width:220px}',
    '.totals{font-size:16px;font-weight:bold}',
    '.list-pager{position:sticky;top:0;background:#fff;padding:8px 0;display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
    '.list-pager button:disabled{opacity:.45;cursor:default}',
    '.price-filter{flex-direction:row;align-items:center;align-self:center;font-size:14px}',
    '.table-wrap{overflow-x:auto}',
    '.csv-preview{color:#1c1e21;width:min(480px,94vw);max-height:90vh;overflow:auto;overflow-wrap:anywhere;border:1px solid #b9c8dc;border-radius:10px;padding:18px}',
    '.csv-preview::backdrop{background:rgba(14,28,49,.45)}.csv-preview h2{font-size:17px;margin:0}',
    '.csv-preview p{margin:10px 0}.csv-preview ul{padding-left:24px}.csv-preview button:disabled{opacity:.45;cursor:default}',
    'table{width:100%;border-collapse:collapse;font-size:14px;min-width:720px}',
    'th,td{border-bottom:1px solid #e3e3e3;padding:8px 6px;text-align:left;vertical-align:top}',
    'th{font-size:12px;color:#555}.mono{font-family:ui-monospace,monospace;font-size:12px}',
    '.qty{display:flex;gap:4px;align-items:center}.qty input{width:64px;text-align:center;padding:4px}',
    '.status{font-size:11px;color:#666}.status.failed{color:#b00020}.status.candidates{color:#9a6200}',
    '.history{margin-top:6px;font-size:12px}',
    '.history .cand{display:block;width:100%;text-align:left;margin-top:4px;background:#f7f9fc;color:#1f3a5f;border-color:#b9c8dc}',
    '#toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#222;color:#fff;',
    'padding:10px 18px;border-radius:8px;font-size:14px;z-index:99;max-width:90vw}',
    '.hint{font-size:12px;color:#666;margin-top:6px}',
    '.hint.sync-error{color:#b00020}',
    'a.sheet-btn{display:inline-block;font-size:14px;padding:8px 14px;border-radius:6px;text-decoration:none;',
    'background:#188038;color:#fff;border:1px solid #188038;font-weight:bold}',
    'a.sheet-btn[hidden]{display:none}',
    'header a.sheet-btn{margin-left:auto;background:#fff;color:#188038;border-color:#fff}',
  ].join('\n') });
  document.head.innerHTML = '';
  document.head.appendChild(h('meta', { charset: 'utf-8' }));
  document.head.appendChild(h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }));
  document.head.appendChild(style);
  document.title = '棚卸し・在庫管理 v' + VERSION;
  document.documentElement.removeAttribute('style');
  document.documentElement.className = '';
  document.body.removeAttribute('style');
  document.body.className = '';
  document.body.innerHTML = '';

  els.updateBtn = h('button', { class: 'sub small', text: '更新を確認', onclick: checkUpdate });
  els.updateNote = h('span', { class: 'ver' });
  var sheetLinkAttrs = function () {
    return { class: 'sheet-btn', text: 'スプシを開く', target: '_blank', rel: 'noopener', hidden: '' };
  };
  els.sheetBtnHeader = h('a', sheetLinkAttrs());
  var header = h('header', {},
    h('h1', { text: '棚卸し・在庫管理 v' + VERSION }),
    els.updateBtn, els.updateNote, els.sheetBtnHeader);

  // 設定
  els.gasStatus = h('div', { class: 'hint' });
  els.gasInput = h('input', { type: 'text', placeholder: 'GAS URL または ASINスキャナーの設定用リンクを貼り付け',
    style: 'flex:1;min-width:260px', autocomplete: 'off' });
  els.tokens = h('span', { class: 'hint' });
  var settings = h('section', {},
    h('h2', { text: '設定（GAS）' }),
    els.gasStatus,
    h('div', { class: 'row' }, els.gasInput,
      h('button', { text: '保存', onclick: saveGas }),
      h('button', { class: 'sub', text: '削除', onclick: clearGas }),
      h('button', { class: 'sub', text: '未取得をまとめて取得', onclick: function () { fetchAllMissing(false); } })),
    h('div', { class: 'hint' },
      'GAS URLはこの端末のTampermonkey内だけに保存され、画面には表示されません。', els.tokens));

  // スプシ連携
  els.sheetStatus = h('div', { class: 'hint' });
  els.sheetInput = h('input', { type: 'text', placeholder: 'スプシ連携用GASのウェブアプリURLを貼り付け',
    style: 'flex:1;min-width:260px', autocomplete: 'off' });
  els.sheetSaveBtn = h('button', { text: '保存', onclick: saveSheetGas });
  var sheetSection = h('section', {},
    h('h2', { text: 'スプシ連携（在庫の自動蓄積）' }),
    els.sheetStatus,
    h('div', { class: 'row' }, els.sheetInput, els.sheetSaveBtn,
      h('button', { class: 'sub', text: '解除', onclick: clearSheetGas }),
      h('button', { class: 'sub', text: '今すぐ送信', onclick: syncNow }),
      h('button', { class: 'sub', text: '全件を送り直す', onclick: resendAll })),
    h('div', { class: 'hint' },
      '在庫の追加・数量変更・編集・削除は数秒後に自動でスプシへ送られ、「在庫一覧」シートが最新に、'
      + '「更新履歴」シートに変更が1行ずつ蓄積されます。GASのコードは ',
      h('a', { href: SHEET_GAS_CODE_URL, target: '_blank', rel: 'noopener', text: 'inventory-sheet.gs' }),
      ' を新しいスプレッドシートの Apps Script に貼り付けてウェブアプリとしてデプロイしてください。'));

  // スキャン
  els.scanJan = h('input', { id: 'scan-jan', type: 'text', inputmode: 'numeric',
    placeholder: 'JANをスキャン（または入力してEnter）', autocomplete: 'off' });
  els.scanQty = h('input', { type: 'number', value: '1', min: '1', style: 'width:90px' });
  els.scanPrice = h('input', { type: 'number', min: '0', placeholder: '未入力可', style: 'width:130px' });
  els.scanDate = h('input', { type: 'date', value: todayStr() });
  els.scanDateDefault = todayStr();
  els.scanJan.addEventListener('keydown', function (ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Enter') { ev.preventDefault(); addScan(); }
  });
  // IMEオンでスキャンされた場合、変換確定後に全角数字を救済して追加する。
  // 確定のEnterはIMEが使うので addScan の警告が出ない。8桁以上あるのに検算が合わなければ
  // ここで警告して全選択する（残したままだと次のスキャンが後ろにつながり、黙って失敗し続ける）
  els.scanJan.addEventListener('compositionend', function () {
    var raw = els.scanJan.value;
    var jan = toCheckedJan(raw);
    if (jan) { els.scanJan.value = jan; addScan(); return; }
    if (toHalfWidthDigits(raw).replace(/\D/g, '').length >= 8) {
      toast('「' + raw.trim() + '」はJANの検算が合いません。追加しませんでした。');
      els.scanJan.select();
    }
  });
  els.lastScan = h('div', { class: 'hint', role: 'status', hidden: '' });
  var scan = h('section', {},
    h('h2', { text: 'スキャンして追加' }),
    h('div', { class: 'row' },
      h('label', { style: 'flex:1;min-width:220px' }, 'JANコード', els.scanJan),
      h('label', {}, '数量', els.scanQty),
      h('label', {}, '金額（1個）', els.scanPrice),
      h('label', {}, '購入日', els.scanDate),
      h('button', { text: '追加', onclick: addScan })),
    els.lastScan,
    h('div', { class: 'hint', text: 'バーコードスキャナーで連続スキャンすると数量が蓄積されます。ものが多いときは数量を手打ちして1回スキャンしてください（追加後、数量は1に、金額は空に戻ります。購入日は残ります）。同じJAN・購入日・金額は合算、違うロットは別行になります。購入日・金額を未指定でスキャンすると、購入履歴（仕入れシート／Gmail領収書）を自動で調べ、JANかASINが一致する仕入れシートの記録があれば購入日・金額を自動で反映します（複数あればスキャン日以前で最新のもの。他の候補にはクリックで差し替え可。金額は仕入値÷販売入数の1個あたり）。領収書は注文合計のため、クリックした場合のみ反映します。' }));

  // 手入力
  els.mName = h('input', { type: 'text', placeholder: '商品名', style: 'flex:1;min-width:200px' });
  els.mAsin = h('input', { type: 'text', placeholder: 'ASIN', style: 'width:130px' });
  els.mJan = h('input', { type: 'text', placeholder: 'JAN（任意）', style: 'width:160px' });
  var manual = h('section', {},
    h('h2', { text: '手入力で追加' }),
    h('div', { class: 'row' }, els.mName, els.mAsin, els.mJan,
      h('button', { class: 'sub', text: '手入力で追加', onclick: addManual })),
    h('div', { class: 'hint', text: '数量・金額・購入日は上のスキャン欄の値を使います。' }));

  // 一覧
  els.search = h('input', { type: 'search', placeholder: '商品名 / ASIN / JAN で検索', style: 'flex:1;min-width:200px' });
  var searchTimer;
  function updateFilter() {
    clearTimeout(searchTimer);
    state.search = els.search.value.trim();
    state.missingPriceOnly = els.priceFilter.checked;
    state.listPage = 0;
    renderList();
  }
  els.search.addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(updateFilter, 100);
  });
  els.priceFilter = h('input', { type: 'checkbox' });
  els.priceFilter.addEventListener('change', updateFilter);
  els.clearFilter = h('button', { class: 'sub small', text: '絞り込みを解除', onclick: function () {
    els.search.value = '';
    els.priceFilter.checked = false;
    updateFilter();
    els.search.focus();
  } });
  els.pageSummary = h('span', { role: 'status' });
  els.prevPage = h('button', { class: 'sub small', text: '前の50件', onclick: function () {
    state.listPage--; renderList();
  } });
  els.nextPage = h('button', { class: 'sub small', text: '次の50件', onclick: function () {
    state.listPage++; renderList();
  } });
  els.file = h('input', { type: 'file', accept: '.csv,text/csv', style: 'display:none' });
  els.file.addEventListener('change', importCsv);
  els.totals = h('div', { class: 'totals' });
  els.tbody = h('tbody');
  els.sheetBtnList = h('a', sheetLinkAttrs());
  var list = h('section', {},
    h('h2', { text: '在庫一覧' }),
    h('div', { class: 'row' }, els.search,
      h('label', { class: 'price-filter' }, els.priceFilter, '金額未入力のみ'),
      els.clearFilter, els.totals, els.sheetBtnList,
      h('button', { class: 'sub', text: 'CSV書き出し', onclick: exportCsv }),
      h('button', { class: 'sub', text: 'CSV取り込み', onclick: function () { els.file.click(); } }),
      els.file),
    h('div', { class: 'list-pager' }, els.pageSummary, els.prevPage, els.nextPage),
    h('div', { class: 'table-wrap' },
      h('table', {},
        h('thead', {}, h('tr', {},
          h('th', { text: '商品名' }), h('th', { text: 'ASIN / JAN' }), h('th', { text: '購入日' }),
          h('th', { text: '金額' }), h('th', { text: '数量' }), h('th', { text: '合計' }), h('th', { text: '操作' }))),
        els.tbody)));

  els.toast = h('div', { id: 'toast', hidden: '' });
  document.body.appendChild(header);
  document.body.appendChild(h('main', {}, scan, settings, sheetSection, manual, list));
  document.body.appendChild(els.toast);

  var coarsePointer = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  // スキャン欄へフォーカス復帰（他の入力を触っていないとき。タッチ端末ではキーボードが開くのでしない）
  document.addEventListener('focusout', function () {
    if (coarsePointer) return;
    setTimeout(function () {
      var a = document.activeElement;
      var tag = a && a.tagName;
      if (document.querySelector('dialog[open]')) return;
      if (!a || a === document.body || (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && tag !== 'BUTTON' && tag !== 'A')) {
        els.scanJan.focus();
      }
    }, 60);
  });
  document.addEventListener('click', function (ev) {
    if (coarsePointer) return;
    if (window.getSelection && String(window.getSelection())) return;
    var t = ev.target;
    if (t && t.closest && t.closest('input,select,textarea,button,a,label,option,dialog')) return;
    els.scanJan.focus();
  });

  // スキャナーの高速入力（数字の連続+Enter）を、フォーカス先に関係なく拾う。
  // 人の打鍵との区別は間隔（50ms未満の連続）で行い、入り込んだ数字は元の値に戻す。
  // ただし手入力のJAN欄・編集中のJAN欄は、JANをスキャンして入れるための欄なので横取りしない
  var burst = { s: '', t: 0, target: null, before: null, beforeIndex: -1 };
  var isJanInput = function (t) {
    return t === els.mJan || !!(t && t.getAttribute && t.getAttribute('data-edit-field') === 'jan');
  };
  document.addEventListener('keydown', function (ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.target === els.scanJan || (ev.target.closest && ev.target.closest('dialog'))) return;
    if (isJanInput(ev.target)) { burst.s = ''; return; }
    var now = performance.now();
    if (!burst.s || now - burst.t > 50 || burst.target !== ev.target) {
      burst.s = '';
      burst.target = ev.target;
      burst.beforePage = state.listPage;
      burst.before = (ev.target && 'value' in ev.target) ? ev.target.value : null;
      burst.beforeIndex = (ev.target && typeof ev.target.selectedIndex === 'number')
        ? ev.target.selectedIndex : -1;
    }
    burst.t = now;
    var digit = /^[0-9]$/.test(ev.key) ? ev.key
      : (/^[０-９]$/.test(ev.key) ? toHalfWidthDigits(ev.key) : '');
    if (digit) { burst.s += digit; return; }
    if (ev.key === 'Enter' && burst.s.length >= 8) {
      ev.preventDefault();
      ev.stopPropagation();
      if (burst.target && burst.before != null && 'value' in burst.target) {
        burst.target.value = burst.before;
      }
      if (burst.target && burst.beforeIndex >= 0
          && typeof burst.target.selectedIndex === 'number') {
        burst.target.selectedIndex = burst.beforeIndex;
      }
      if (burst.target === els.search) {
        clearTimeout(searchTimer);
        state.search = els.search.value.trim();
        state.listPage = burst.beforePage;
        renderList();
      } else {
        captureEditDraft();
      }
      els.scanJan.value = burst.s;
      burst.s = '';
      addScan();
    } else if (ev.key.length === 1) {
      burst.s = '';
    }
  }, true);

  render();
  if (loadWarning) toast(loadWarning);
  els.scanJan.focus();
  autoFetchOnStartup();
  if (state.sheetGasUrl) scheduleSync(1500);
  // タブを離れるときは待たずに送る（閉じる前に送り切るため）
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && sync.timer && !sync.busy && !sync.failCount) flushSync();
  });
}

// 前回取得しきれなかった行（取得中に閉じた等）の商品名・購入履歴を、起動時に自動で取りにいく
function autoFetchOnStartup() {
  if (!state.gasUrl) return;
  state.items.slice().forEach(function (it) {
    if (it.jan && (!it.lookupStatus || it.lookupStatus === 'none') && (!it.name || !it.asin)) queueLookup(it, {});
    if ((it.jan || it.asin || it.name) && (!it.historyStatus || it.historyStatus === 'none')) {
      queueHistory(it, false);
    }
  });
}

var pendingRender = 0;
function requestRender() {
  if (pendingRender) return;
  pendingRender = requestAnimationFrame(function () {
    pendingRender = 0;
    render();
  });
}

function render() {
  if (pendingRender) {
    cancelAnimationFrame(pendingRender);
    pendingRender = 0;
  }
  if (!els.gasStatus) return;
  els.gasStatus.textContent = state.gasUrl
    ? 'GAS設定済み。JANから商品名・ASINと購入履歴を取得できます。'
    : 'GAS未設定です。蓄積と手入力は使えます。商品名・ASIN・購入履歴の自動取得にはGAS URLを登録してください。';
  els.tokens.textContent = state.tokensLeft == null ? '' : ' Keepaトークン残り: ' + state.tokensLeft;
  renderList();
  renderSyncStatus();
}

function statusText(it) {
  switch (it.lookupStatus) {
    case 'pending': return '取得中…';
    case 'failed': return '取得失敗';
    case 'candidates': return '候補を選択してください';
    case 'ok': return it.asin ? '' : 'ASIN未取得';
    default: return it.jan ? '未取得' : '';
  }
}

// 編集欄に出す値（行の今の値）。購入日は日付欄に入る形のときだけ出す
function editSnapshot(it) {
  return {
    name: it.name || '', asin: it.asin || '', jan: it.jan || '',
    date: isIsoDate(it.purchaseDate) ? it.purchaseDate : '',
    price: it.unitPrice == null ? '' : String(it.unitPrice),
    qty: String(it.quantity),
  };
}

// 再描画で編集中・入力中の内容を失わないよう退避/復元する。
// base は「ユーザーが触っていない欄」の基準値。base と同じ欄は、描き直すたびに行の今の値へ
// 追従させる（編集中に届いた数量の加算・商品名の取得・履歴の反映を、保存で消さないため）
function captureEditDraft() {
  if (state.editingId == null || !els.tbody) return;
  var editor = els.tbody.querySelector('tr[data-editor]');
  if (!editor || editor.dataset.editor !== String(state.editingId)) return;
  // 下書きは editRow が編集を始めたときに作る
  var prev = state.editDraft && state.editDraft.id === state.editingId ? state.editDraft : null;
  if (!prev) return;
  var values = {};
  editor.querySelectorAll('[data-edit-field]').forEach(function (f) { values[f.dataset.editField] = f.value; });
  state.editDraft = { id: state.editingId, values: values, base: prev.base };
}

var visibleRows = new Map();
var updatingRows = false;
function renderList() {
  if (!els.tbody) return;
  captureEditDraft();
  var active = document.activeElement;
  var preserveKey = active && active.getAttribute ? active.getAttribute('data-preserve') : null;
  var preserveValue = preserveKey && active.value !== active.defaultValue ? active.value : null;
  var preserveStart = preserveKey && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  var preserveEnd = preserveStart == null ? null : active.selectionEnd;

  var q = state.search.toLowerCase();
  var filtered = !!q || state.missingPriceOnly;
  var shown = [], totalQty = 0, totalAmt = 0, matchedQty = 0, matchedAmt = 0;
  state.items.forEach(function (it) {
    var amount = it.unitPrice == null ? 0 : it.unitPrice * it.quantity;
    totalQty += it.quantity;
    totalAmt += amount;
    if (state.missingPriceOnly && it.unitPrice != null) return;
    if (q && !(it.name || '').toLowerCase().includes(q)
        && !(it.asin || '').toLowerCase().includes(q) && !(it.jan || '').includes(q)) return;
    shown.push(it);
    matchedQty += it.quantity;
    matchedAmt += amount;
  });
  els.totals.textContent = '総数量 ' + totalQty.toLocaleString('ja-JP') + ' / 総金額 ' + yen(totalAmt);
  var lastPage = Math.max(0, Math.ceil(shown.length / LIST_PAGE_SIZE) - 1);
  state.listPage = Math.min(Math.max(0, state.listPage), lastPage);
  var start = state.listPage * LIST_PAGE_SIZE;
  var end = Math.min(start + LIST_PAGE_SIZE, shown.length);
  var summary = (filtered ? '検索結果 ' : '全 ') + shown.length.toLocaleString('ja-JP') + '件';
  if (lastPage) summary += '（' + (start + 1) + '〜' + end + '件を表示）';
  if (filtered) {
    summary += ' / 数量 ' + matchedQty.toLocaleString('ja-JP');
    if (!state.missingPriceOnly) summary += ' / 金額 ' + yen(matchedAmt);
  }
  if (els.pageSummary.textContent !== summary) els.pageSummary.textContent = summary;
  els.clearFilter.hidden = !filtered;
  els.prevPage.hidden = els.nextPage.hidden = lastPage === 0;
  els.prevPage.disabled = state.listPage === 0;
  els.nextPage.disabled = state.listPage === lastPage;

  // 表示中の行だけを保持し、他行の取得完了・数量変更で入力中のDOMを作り直さない。
  var nextRows = new Map();
  var pageNodes = [];
  shown.slice(start, end).forEach(function (it) {
    var editing = state.editingId === it.id;
    var row = visibleRows.get(it.id);
    // 候補配列と反映済み履歴は取得のたびに置き換わるため、参照の比較で足りる。
    var fields = [!!state.gasUrl, it.name, it.asin, it.jan, it.purchaseDate,
      it.unitPrice, it.priceNote, it.lookupStatus, it.candidates, it.historyStatus, it.historyCandidates, it.historyApplied];
    // 編集中の行も、取得・履歴反映・スキャンの加算で行が変わったら描き直す
    // （触っていない欄を今の値にする。触った欄は下書きの入力を残す）
    if (editing) fields.push(it.quantity);
    if (!row || row.item !== it || row.editing !== editing
        || fields.some(function (value, i) { return value !== row.fields[i]; })) {
      row = { item: it, fields: fields, editing: editing, quantity: it.quantity,
        node: editing ? editRow(it) : itemRow(it) };
    } else if (!editing && row.quantity !== it.quantity) {
      // 数量確定の直後に押される同じ行のボタンを、クリック途中で取り除かない。
      var input = row.node.querySelector('.qty input');
      if (input !== active || input.value === input.defaultValue) input.value = String(it.quantity);
      input.defaultValue = String(it.quantity);
      row.node.querySelector('.line-total').textContent = yen(it.unitPrice == null ? null : it.unitPrice * it.quantity);
      row.quantity = it.quantity;
    }
    nextRows.set(it.id, row);
    pageNodes.push(row.node);
  });
  if (!shown.length) {
    pageNodes.push(h('tr', {}, h('td', { colspan: '7', class: 'hint',
      text: state.items.length ? '条件に一致する行がありません。' : 'まだ在庫がありません。JANをスキャンしてください。' })));
  }
  var wanted = new Set(pageNodes);
  updatingRows = true;
  Array.from(els.tbody.children).forEach(function (tr) { if (!wanted.has(tr)) tr.remove(); });
  pageNodes.forEach(function (tr, index) {
    var current = els.tbody.children[index] || null;
    if (current !== tr) els.tbody.insertBefore(tr, current);
  });
  visibleRows = nextRows;
  updatingRows = false;

  if (preserveKey && document.activeElement !== active) {
    var restored = els.tbody.querySelector('[data-preserve="' + preserveKey + '"]');
    if (restored) {
      if (preserveValue != null) restored.value = preserveValue;
      restored.focus({ preventScroll: true });
      if (preserveStart != null && restored.setSelectionRange) {
        try { restored.setSelectionRange(preserveStart, preserveEnd); } catch (e) {}
      }
    }
  }
}

function historyCell(it) {
  var box = h('div', { class: 'history' });
  if (it.historyApplied) {
    box.appendChild(h('div', { class: 'status',
      text: (it.historyApplied.auto ? '履歴から自動反映: ' : '履歴から反映済み: ') + it.historyApplied.label }));
    box.appendChild(h('button', { class: 'sub small', text: '反映を取り消す',
      onclick: function () { revertHistory(it); } }));
    var others = (it.historyCandidates || []).filter(function (c) {
      return historyCandidateLabel(c) !== it.historyApplied.label;
    });
    if (others.length) {
      box.appendChild(h('div', { class: 'status', text: '他の候補（クリックで差し替え）' }));
      others.forEach(function (c) {
        box.appendChild(h('button', { class: 'cand small', text: historyCandidateLabel(c),
          onclick: function () { applyHistoryCandidate(it, c, false); } }));
      });
    }
    return box;
  }
  if (it.historyStatus === 'pending') {
    box.appendChild(h('div', { class: 'status', text: '購入履歴を確認中…' }));
    return box;
  }
  if (it.historyStatus === 'failed') {
    box.appendChild(h('div', { class: 'status failed', text: '購入履歴の取得に失敗しました' }));
    box.appendChild(h('button', { class: 'sub small', text: '履歴を再取得',
      onclick: function () { queueHistory(it, true); } }));
    return box;
  }
  var cands = it.historyCandidates || [];
  if (cands.length) {
    box.appendChild(h('div', { class: 'status',
      text: '購入履歴候補（クリックで購入日・金額を反映）' }));
    cands.forEach(function (c) {
      box.appendChild(h('button', { class: 'cand small', text: historyCandidateLabel(c),
        onclick: function () { applyHistoryCandidate(it, c, false); } }));
    });
  }
  return box;
}

function itemRow(it) {
  var nameCell = h('td', {},
    h('div', { text: it.name || '（商品名未取得）' }),
    h('div', { class: 'status ' + (it.lookupStatus || ''), text: statusText(it) }));
  if (it.lookupStatus === 'candidates' && it.candidates && it.candidates.length) {
    var sel = h('select', { style: 'max-width:320px' });
    sel.appendChild(h('option', { value: '', text: '候補を選ぶ…' }));
    it.candidates.forEach(function (c, i) {
      sel.appendChild(h('option', { value: String(i), text: (c.title || c.asin) + ' [' + c.asin + ']' }));
    });
    sel.addEventListener('change', function () {
      if (sel.value === '') return;
      var c = it.candidates[Number(sel.value)];
      if (!c) return;
      it.name = c.title || it.name; it.asin = c.asin;
      it.lookupStatus = 'ok'; it.candidates = [];
      cacheProduct(it);
      persist(); render(); els.scanJan.focus();
      queueHistory(it, false);
    });
    nameCell.appendChild(sel);
  }
  nameCell.appendChild(historyCell(it));

  var qtyInput = h('input', { type: 'number', value: String(it.quantity), min: '0', max: MAX_QTY, required: '',
    'data-preserve': 'qty-' + it.id });
  function commitQty() {
    if (updatingRows || !qtyInput.isConnected) return;
    var v = qtyInput.valueAsNumber;
    if (!qtyInput.validity.valid || !Number.isInteger(v)) {
      qtyInput.value = String(it.quantity);
      toast('数量は0〜' + MAX_QTY + 'の整数で入力してください。');
      return;
    }
    qtyInput.value = qtyInput.defaultValue = String(v);
    if (v === it.quantity) return;
    it.quantity = v; it.updatedAt = new Date().toISOString();
    persist(); render();
  }
  qtyInput.addEventListener('change', commitQty);
  qtyInput.addEventListener('blur', commitQty);

  var actions = h('td', {},
    h('button', { class: 'sub small', text: '編集', onclick: function () {
      cancelEdit();
      if (!findItem(it.id)) return;   // 編集していた行に統合された
      state.editingId = it.id; renderList();
    } }),
    ' ',
    h('button', { class: 'danger small', text: '削除', onclick: function () {
      if (!confirm('この行を削除しますか？')) return;
      state.items = state.items.filter(function (x) { return x.id !== it.id; });
      state.lookupQueue.delete(it.id);
      state.historyQueue.delete(it.id);
      persist(); render(); els.scanJan.focus();
    } }));
  if (it.jan && it.lookupStatus !== 'pending') {
    actions.appendChild(document.createTextNode(' '));
    actions.appendChild(h('button', { class: 'sub small', text: '再取得',
      onclick: function () { queueLookup(it, { force: true }); } }));
  }
  if (state.gasUrl && (it.jan || it.asin || it.name) && it.historyStatus !== 'pending') {
    actions.appendChild(document.createTextNode(' '));
    actions.appendChild(h('button', { class: 'sub small', text: '履歴',
      onclick: function () { queueHistory(it, true); } }));
  }

  var priceCell = h('td', {}, h('div', { text: yen(it.unitPrice) }));
  if (it.priceNote) priceCell.appendChild(h('div', { class: 'status', text: it.priceNote }));

  return h('tr', {},
    nameCell,
    h('td', { class: 'mono' }, it.asin || '—', h('br'), it.jan || ''),
    h('td', { text: it.purchaseDate || '' }),
    priceCell,
    h('td', {}, h('div', { class: 'qty' },
      h('button', { class: 'sub small', text: '−', onclick: function () { adjust(it, -1); } }),
      qtyInput,
      h('button', { class: 'sub small', text: '＋', onclick: function () { adjust(it, 1); } }))),
    h('td', { class: 'line-total', text: it.unitPrice == null ? '—' : yen(it.unitPrice * it.quantity) }),
    actions);
}

function adjust(it, delta) {
  var nextQty = Math.min(MAX_QTY, Math.max(0, it.quantity + delta));
  if (nextQty === it.quantity) return;
  it.quantity = nextQty;
  it.updatedAt = new Date().toISOString();
  persist(); render(); els.scanJan.focus();
}

// 編集をやめる。編集中に履歴が反映されて同じロットになっていた行は、ここで統合する
function cancelEdit() {
  var edited = state.editingId == null ? null : findItem(state.editingId);
  state.editingId = null;
  state.editDraft = null;
  if (edited && mergeIntoExistingLot(state.items, edited)) persist();
  renderList();
}

function editRow(it) {
  var now = editSnapshot(it);
  var draft = (state.editDraft && state.editDraft.id === it.id) ? state.editDraft : null;
  if (!draft) {
    draft = state.editDraft = { id: it.id, values: Object.assign({}, now), base: Object.assign({}, now) };
  }
  // 触った欄（基準値から変えた欄）はその入力を、触っていない欄は行の今の値を出す
  Object.keys(now).forEach(function (k) {
    if (draft.values[k] == null || draft.values[k] === draft.base[k]) {
      draft.values[k] = now[k];
      draft.base[k] = now[k];
    }
  });
  var base = draft.base;
  var val = function (key) { return draft.values[key]; };
  var f = {
    name: h('input', { type: 'text', value: val('name'), style: 'width:100%',
      'data-edit-field': 'name', 'data-preserve': 'edit-' + it.id + '-name' }),
    asin: h('input', { type: 'text', value: val('asin'), style: 'width:120px',
      'data-edit-field': 'asin', 'data-preserve': 'edit-' + it.id + '-asin' }),
    jan: h('input', { type: 'text', value: val('jan'), style: 'width:150px',
      'data-edit-field': 'jan', 'data-preserve': 'edit-' + it.id + '-jan' }),
    date: h('input', { type: 'date', value: val('date'),
      'data-edit-field': 'date', 'data-preserve': 'edit-' + it.id + '-date' }),
    price: h('input', { type: 'number', value: val('price'),
      min: '0', max: MAX_PRICE, style: 'width:110px', 'data-edit-field': 'price', 'data-preserve': 'edit-' + it.id + '-price' }),
    qty: h('input', { type: 'number', value: val('qty'), min: '0', max: MAX_QTY, required: '', style: 'width:80px',
      'data-edit-field': 'qty', 'data-preserve': 'edit-' + it.id + '-qty' }),
  };
  Object.keys(f).forEach(function (k) {
    f[k].addEventListener('input', captureEditDraft);
    f[k].addEventListener('change', captureEditDraft);
  });
  // 基準値から変えた欄だけを検証・保存する。触っていない欄は行の今の値のまま
  // （旧版で保存した検算の合わないJANや、日付欄に出せない購入日を勝手に変えない）
  var touched = function (k) {
    if (f[k].validity && f[k].validity.badInput) return true;
    return f[k].value !== base[k];
  };
  return h('tr', { 'data-editor': String(it.id) },
    h('td', {}, f.name),
    h('td', {}, f.asin, h('br'), f.jan),
    h('td', {}, f.date),
    h('td', {}, f.price),
    h('td', {}, f.qty),
    h('td', { text: '—' }),
    h('td', {},
      h('button', { class: 'small', text: '保存', onclick: function () {
        var jan = it.jan;
        if (touched('jan')) {
          var janRaw = f.jan.value.trim();
          jan = janRaw ? toCheckedJan(janRaw) : '';
          if (janRaw && !jan) { toast('JANの検算が合いません。保存しませんでした。'); f.jan.focus(); return; }
        }
        var price = it.unitPrice;
        if (touched('price')) {
          price = f.price.value === '' ? null : f.price.valueAsNumber;
          if (!f.price.validity.valid || (price != null && !Number.isInteger(price))) {
            toast('金額は0〜' + MAX_PRICE + 'の整数で入力してください。'); f.price.focus(); return;
          }
        }
        var qty = it.quantity;
        if (touched('qty')) {
          qty = f.qty.valueAsNumber;
          if (!f.qty.validity.valid || !Number.isInteger(qty)) {
            toast('数量は0〜' + MAX_QTY + 'の整数で入力してください。'); f.qty.focus(); return;
          }
        }
        var date = touched('date') ? (f.date.value || todayStr()) : it.purchaseDate;
        var nameTyped = touched('name'), asinTyped = touched('asin');
        var janChanged = jan !== it.jan;
        var dateChanged = date !== it.purchaseDate;
        var priceChanged = price !== it.unitPrice;
        if (nameTyped) it.name = f.name.value.trim();
        if (asinTyped) it.asin = f.asin.value.trim().toUpperCase();
        it.jan = jan;
        it.purchaseDate = date;
        it.unitPrice = price;
        it.quantity = qty;
        if (dateChanged || priceChanged) {
          it.autoHistoryEligible = false;
          it.historyApplied = null;
          it.priceNote = '';
        }
        if (janChanged) {
          it.candidates = [];
          it.historyCandidates = [];
          it.historyStatus = 'none';
          it.historyKey = '';
          it.lookupStatus = (it.name && it.asin) ? 'ok' : 'none';
        } else if ((nameTyped || asinTyped) && (it.name || it.asin)) {
          it.lookupStatus = 'ok';
        }
        // 手で直した商品名・ASINはこのJANのキャッシュにする。JANだけを変えた保存では書かない
        // （前のJANで取得した商品名・ASINを、新しいJANの正解として広めないため）
        if (it.name && (janChanged ? (nameTyped && asinTyped) : (nameTyped || asinTyped))) cacheProduct(it);
        it.updatedAt = new Date().toISOString();
        state.editingId = null;
        state.editDraft = null;
        var merged = mergeIntoExistingLot(state.items, it);
        persist(); render(); els.scanJan.focus();
        var notes = [];
        if (merged) notes.push('同一ロットの行に合算しました。');
        var target = merged || it;
        // JANを変えても、触っていない商品名・ASINは変更前の値を残す（手入力の値のこともあるため）。
        // 自動取得は空欄だけを埋めるので、新しいJANで取り直す方法を案内する
        var kept = !merged && janChanged && target.jan
          ? [!nameTyped && target.name ? '商品名' : '', !asinTyped && target.asin ? 'ASIN' : ''].filter(Boolean) : [];
        if (target.jan && (!target.name || !target.asin)
            && (janChanged || target.lookupStatus === 'none')) {
          queueLookup(target, {});
        }
        if (kept.length) {
          notes.push('変更前の' + kept.join('・') + 'を残しています。新しいJANで取り直すには「再取得」を押してください。');
        }
        if (historyKey(target) !== target.historyKey) queueHistory(target, false);
        if (notes.length) toast(notes.join(''));
      } }),
      ' ',
      h('button', { class: 'sub small', text: '取消', onclick: function () {
        cancelEdit(); els.scanJan.focus();
      } })));
}

// ---------- 操作 ----------

// 日付をまたいだら、既定値のままの購入日を今日に追従させる
function refreshScanDateDefault() {
  var today = todayStr();
  if (els.scanDate.value === els.scanDateDefault && els.scanDateDefault !== today) {
    els.scanDate.value = today;
  }
  els.scanDateDefault = today;
}

// 不正な入力なら null を返し、理由をトースト表示する
function scanParams() {
  refreshScanDateDefault();
  if (els.scanPrice.validity && els.scanPrice.validity.badInput) {
    toast('金額の入力が不正です。'); return null;
  }
  if (els.scanQty.validity && els.scanQty.validity.badInput) {
    toast('数量の入力が不正です。'); return null;
  }
  var qty = els.scanQty.value === '' ? 1 : Number(els.scanQty.value);
  var price = els.scanPrice.value === '' ? null : Number(els.scanPrice.value);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
    toast('数量は1〜' + MAX_QTY + 'の整数で入力してください。'); return null;
  }
  if (price != null && (!Number.isInteger(price) || price < 0 || price > MAX_PRICE)) {
    toast('金額は0〜' + MAX_PRICE + '円の整数で入力してください。'); return null;
  }
  return {
    quantity: qty,
    unitPrice: price,
    purchaseDate: els.scanDate.value || todayStr(),
  };
}

function newEntry(fields, p) {
  return Object.assign({
    id: nextId(), jan: '', name: '', asin: '',
    purchaseDate: p.purchaseDate, unitPrice: p.unitPrice, quantity: p.quantity,
    lookupStatus: 'none', candidates: [],
    historyStatus: 'none', historyCandidates: [], historyKey: '', historyApplied: null,
    priceNote: '',
    // 購入日・金額が既定値のままなら、履歴候補1件の自動反映を許可する
    autoHistoryEligible: p.unitPrice == null && p.purchaseDate === todayStr(),
    scanDateDefault: p.purchaseDate,
    updatedAt: new Date().toISOString(),
  }, fields);
}

// 前の商品の数量・金額のまま次の商品を追加する事故防止。購入日は続けて使うので残す
function resetScanAmounts() {
  els.scanQty.value = '1';
  els.scanPrice.value = '';
}

function addScan() {
  var raw = els.scanJan.value.trim();
  if (!raw) return;
  var jan = toCheckedJan(raw);
  if (!jan) {
    toast('「' + raw + '」はJANの検算が合いません。追加しませんでした。');
    els.scanJan.select();
    return;
  }
  // 追加できないときは全選択し、次のスキャンが後ろにつながらないようにする
  var p = scanParams();
  if (!p) { els.scanJan.select(); return; }
  var entry = newEntry({ jan: jan }, p);
  var result = addToItems(state.items, entry);
  if (result.overflow) {
    toast('このロットの数量が上限 ' + MAX_QTY + ' 個を超えるため追加できません。');
    els.scanJan.select();
    return;
  }
  els.scanJan.value = '';
  resetScanAmounts();
  els.lastScan.textContent = '直前のスキャン　' + (result.item.name ? result.item.name + ' / ' : '') + jan
    + '　今回 +' + p.quantity + '個（読み取り時のロット計 ' + result.item.quantity + '個）';
  els.lastScan.hidden = false;
  persist(); render(); els.scanJan.focus();
  toast((result.merged ? '合算しました' : '追加しました') + '（JAN ' + jan + ' / 数量 ' + result.item.quantity + '）');
  if (result.item.lookupStatus === 'none') queueLookup(result.item, {});
  queueHistory(result.item, false);
}

function addManual() {
  var name = els.mName.value.trim();
  var asin = els.mAsin.value.trim().toUpperCase();
  var janRaw = els.mJan.value.trim();
  var jan = janRaw ? toCheckedJan(janRaw) : '';
  if (janRaw && !jan) { toast('JANの検算が合いません。'); return; }
  if (!name && !asin && !jan) { toast('商品名・ASIN・JANのどれかを入力してください。'); return; }
  var p = scanParams();
  if (!p) return;
  var entry = newEntry({ jan: jan, name: name, asin: asin,
    lookupStatus: (name && asin) ? 'ok' : 'none' }, p);
  var result = jan ? addToItems(state.items, entry) : { item: entry, merged: false };
  if (result.overflow) { toast('このロットの数量が上限 ' + MAX_QTY + ' 個を超えるため追加できません。'); return; }
  if (!jan) state.items.unshift(entry);
  if (name && asin) cacheProduct(entry);
  els.mName.value = ''; els.mAsin.value = ''; els.mJan.value = '';
  resetScanAmounts();
  persist(); render(); els.scanJan.focus();
  if (result.item.jan && result.item.lookupStatus === 'none') queueLookup(result.item, {});
  queueHistory(result.item, false);
}

function saveGas() {
  var url = extractGasUrl(els.gasInput.value);
  if (!url) { toast('GAS URLとして読み取れませんでした。'); return; }
  if (url !== state.gasUrl) {
    resetGasJobs(true);
    persist();
  }
  state.gasUrl = url;
  els.gasInput.value = '';
  persistGas(); render();
  toast('GAS URLを保存しました。');
  fetchAllMissing(true);
  state.items.slice().forEach(function (it) {
    if (it.historyStatus !== 'ok') queueHistory(it, false);
  });
}

function resetGasJobs(refreshHistory) {
  state.lookupQueue.clear();
  state.historyQueue.clear();
  state.lookupJob = null;
  state.historyJob = null;
  state.historyCache = {};
  state.items.forEach(function (it) {
    if (it.lookupStatus === 'pending') it.lookupStatus = 'none';
    if (refreshHistory) {
      it.historyStatus = 'none';
      it.historyKey = '';
      it.historyCandidates = [];
    } else if (it.historyStatus === 'pending') it.historyStatus = 'none';
  });
}

function clearGas() {
  state.gasUrl = '';
  resetGasJobs(false);
  persistGas(); persist(); render();
  toast('GAS URLを削除しました。');
}

function fetchAllMissing(silent) {
  if (!state.gasUrl) { if (!silent) toast('先にGAS URLを登録してください。'); return; }
  var targets = state.items.filter(function (it) {
    return it.jan && it.lookupStatus !== 'pending' && it.lookupStatus !== 'candidates'
      && (!it.name || !it.asin);
  });
  if (!targets.length) { if (!silent) toast('未取得の行はありません。'); return; }
  if (!silent) {
    // ボタンで頼まれたときは、名前だけ・見つからなかった結果のキャッシュも使わずに照会し直す
    var cleared = false;
    targets.forEach(function (it) {
      var c = state.cache[it.jan];
      if (c && c.kind && c.kind !== 'ok') { delete state.cache[it.jan]; cleared = true; }
    });
    if (cleared) persistCache();
  }
  targets.forEach(function (it) { queueLookup(it, { retry: true }); });
  if (!silent) toast(targets.length + '件の取得を開始しました。');
}

function exportCsv() {
  var blob = new Blob(['\uFEFF' + itemsToCsv(state.items)], { type: 'text/csv;charset=utf-8' });
  var a = h('a', { href: URL.createObjectURL(blob),
    download: '棚卸し_' + todayStr() + '.csv' });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  els.scanJan.focus();
}

var csvReadSequence = 0;
function importCsv() {
  var file = els.file.files && els.file.files[0];
  els.file.value = '';
  if (!file) return;
  var sequence = ++csvReadSequence;
  file.arrayBuffer().then(function (buf) {
    if (sequence !== csvReadSequence) return;
    var text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch (e) { text = new TextDecoder('shift_jis', { fatal: true }).decode(buf); }
    showCsvPreview(file.name, prepareCsvImport(text, todayStr()));
  }).catch(function (e) {
    if (sequence === csvReadSequence) toast('CSVを読み取れませんでした。' + e.message);
  });
}

function showCsvPreview(filename, preview) {
  var count = preview.entries.length;
  var reviewedItems = state.items;
  var error = h('p', { role: 'alert', class: 'hint sync-error' });
  var dialog = h('dialog', { class: 'csv-preview', 'aria-labelledby': 'csv-preview-title' },
    h('h2', { id: 'csv-preview-title', text: 'CSV取り込みの確認' }),
    h('p', { text: filename }),
    h('p', { text: '取り込み可能 ' + count + '行（合計 ' + preview.quantity.toLocaleString('ja-JP') + '個）／ エラー ' + preview.invalid + '行' }));
  if (preview.errors.length) {
    var errors = h('ul', {});
    preview.errors.forEach(function (reason) { errors.appendChild(h('li', { text: reason })); });
    dialog.appendChild(errors);
    dialog.appendChild(h('p', { text: count
      ? '有効な行だけ追加できます。置き換える場合はエラーを修正してください。'
      : 'CSVのエラーを修正してから再度取り込んでください。' }));
  } else if (count) {
    var samples = h('ul', { 'aria-label': '先頭3件のプレビュー' });
    preview.entries.slice(0, 3).forEach(function (row) {
      samples.appendChild(h('li', { text: (row.name || row.asin || row.jan) + '　' + row.quantity + '個' }));
    });
    dialog.appendChild(samples);
  } else {
    dialog.appendChild(h('p', { text: '取り込めるデータ行がありません。' }));
  }
  if (count) dialog.appendChild(h('p', { class: 'hint',
    text: '「追加する」は同じロットの数量を合算します。「在庫を置き換える」はCSVにない在庫を削除します。' }));
  var add = h('button', { text: preview.invalid ? '有効な行だけ追加する' : '追加する', onclick: function () { apply(false); } });
  var replace = h('button', { class: 'danger', text: '在庫を置き換える', onclick: function () { apply(true); } });
  add.disabled = !count;
  replace.disabled = !count || !!preview.invalid;
  var cancel = h('button', { class: 'sub', autofocus: '', text: 'キャンセル', onclick: function () { dialog.close(); } });
  dialog.appendChild(error);
  dialog.appendChild(h('div', { class: 'row' }, cancel, add, replace));
  dialog.addEventListener('close', function () { dialog.remove(); });
  document.body.appendChild(dialog);
  dialog.showModal();

  function apply(replaceInventory) {
    try {
      if (replaceInventory && reviewedItems !== state.items) {
        reviewedItems = state.items;
        error.textContent = '確認中に在庫が更新されました。現在 ' + reviewedItems.length
          + '行あります。この在庫を置き換える場合はもう一度押してください。';
        return;
      }
      commitCsvImport(preview, replaceInventory);
      dialog.close();
      els.scanJan.focus();
      toast('CSVの' + count + '行を' + (replaceInventory ? '在庫に反映しました。' : '追加しました。'));
    } catch (e) {
      error.textContent = e.message;
    }
  }
}

function commitCsvImport(preview, replace) {
  if (!preview.entries.length || (replace && preview.invalid)) throw new Error('取り込み内容を確認してください。');
  var entries = preview.entries.map(function (row) {
    return newEntry({ name: row.name, asin: row.asin, jan: row.jan,
      lookupStatus: (row.name && row.asin) ? 'ok' : 'none', autoHistoryEligible: false }, row);
  });
  var next = mergeCsvInventory(state.items, entries, replace);
  if (!saveJson(KEYS.items + '.backup', state.items) || !saveJson(KEYS.items, next)) {
    throw new Error('保存できませんでした。ブラウザの空き容量を確認してください。');
  }
  // 追加後も処理中の商品情報・履歴取得が同じ行を参照できるようにする。
  var currentById = new Map(state.items.map(function (item) { return [item.id, item]; }));
  state.items = next.map(function (item) {
    var current = currentById.get(item.id);
    return current ? Object.assign(current, item) : item;
  });
  if (replace) {
    state.editingId = null;
    state.editDraft = null;
  }
  var cacheChanged = false;
  entries.forEach(function (row) {
    if (!row.jan || !row.name || !row.asin) return;
    var saved = state.cache[row.jan];
    if (saved && saved.name === row.name && saved.asin === row.asin) return;
    state.cache[row.jan] = { name: row.name, asin: row.asin };
    cacheChanged = true;
  });
  if (cacheChanged) persistCache();
  inventoryChanged();
  render();
}

function checkUpdate() {
  els.updateNote.textContent = '確認中…';
  GM_xmlhttpRequest({
    method: 'GET', url: RAW_URL + '?t=' + Date.now(), timeout: 20000,
    onload: function (res) {
      if (res.status < 200 || res.status >= 300) {
        els.updateNote.textContent = '確認できませんでした';
        return;
      }
      var m = String(res.responseText || '').match(/\/\/\s*@version\s+([0-9]+(?:\.[0-9]+)*)/);
      if (!m) { els.updateNote.textContent = '確認できませんでした'; return; }
      if (compareVersion(m[1], VERSION) > 0) {
        els.updateNote.innerHTML = '';
        els.updateNote.appendChild(document.createTextNode('新しい版 v' + m[1] + ' があります: '));
        els.updateNote.appendChild(h('a', { href: RAW_URL, text: 'インストール／更新する',
          style: 'color:#ffd97a' }));
      } else {
        els.updateNote.textContent = '最新版です（v' + VERSION + '）';
      }
    },
    onerror: function () { els.updateNote.textContent = '確認できませんでした'; },
    ontimeout: function () { els.updateNote.textContent = '確認できませんでした'; },
    onabort: function () { els.updateNote.textContent = '確認できませんでした'; },
  });
}

buildUi();
})();
