// ==UserScript==
// @name         棚卸し・在庫管理
// @namespace    https://taka5318.github.io/inventory-scanner/
// @version      1.2.0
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

var VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '1.2.0';
var RAW_URL = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js';
var SHEET_GAS_CODE_URL = 'https://github.com/taka5318/mercari-shops-scripts/blob/main/inventory-sheet.gs';
var KEYS = { items: 'inv.items.v1', cache: 'inv.janCache.v1', gas: 'inv.gasUrl.v1',
  sheetGas: 'inv.sheetGasUrl.v1', sheetLink: 'inv.sheetLink.v1', synced: 'inv.sheetSynced.v1' };
var MAX_QTY = 999999;
var MAX_PRICE = 100000000;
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

// items配列に1件追加。同じJAN+購入日+金額は合算。戻り値 {item, merged}
function addToItems(items, entry) {
  for (var i = 0; i < items.length; i++) {
    if (sameLot(items[i], entry)) {
      items[i].quantity = Math.min(MAX_QTY, items[i].quantity + entry.quantity);
      if (!items[i].name && entry.name) items[i].name = entry.name;
      if (!items[i].asin && entry.asin) items[i].asin = entry.asin;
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
      other.quantity = Math.min(MAX_QTY, other.quantity + item.quantity);
      if (!other.name && item.name) other.name = item.name;
      if (!other.asin && item.asin) other.asin = item.asin;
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
  var rows = [], row = [], field = '', inQuotes = false;
  var s = String(text || '').replace(/^\uFEFF/, '');
  for (var i = 0; i < s.length; i++) {
    var ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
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

// 2026/1/5 や 2026-01-05 10:30 を yyyy-mm-dd に。不正は ''
function normalizeDateStr(s) {
  var m = String(s || '').trim().match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (!m) return '';
  var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  var p = function (n) { return String(n).padStart(2, '0'); };
  return y + '-' + p(mo) + '-' + p(d);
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

// GAS action=history の candidates と、旧 action=sku の matches の両方を同じ形にする
// 候補: {source:'shiire'|'receipt', date, price, buyQty, name, mall, shop, orderNo, sku, row}
function normalizeHistoryCandidates(body) {
  var out = [];
  var push = function (c) {
    var date = normalizeDateStr(c.date || c.datetime || '');
    var price = c.source === 'receipt'
      ? (Number(c.totalPrice != null ? c.totalPrice : c.price) || 0)
      : (Number(c.price) || Number(c.actual) || 0);
    out.push({
      source: c.source === 'receipt' ? 'receipt' : 'shiire',
      date: date,
      datetime: String(c.datetime || c.date || ''),
      price: price,
      buyQty: Number(c.buyQty) || 0,
      sellQty: Number(c.sellQty) || 0,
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

// 自動反映する購入履歴候補を選ぶ。無ければ null。
// 条件: スキャン時に購入日・金額が既定値のまま（手入力されていない）/
//       仕入れシート由来で金額・日付が有効な候補がある。
// 複数あるときは、スキャン日以前で最も新しい仕入れを選ぶ（無ければ最新）。
// 領収書(Gmail)は注文合計で1個あたりの金額ではないため、自動では選ばない。
function pickAutoHistoryCandidate(item, candidates) {
  if (!item || !item.autoHistoryEligible) return null;
  if (item.unitPrice != null) return null;
  if (item.purchaseDate !== item.scanDateDefault) return null;
  var usable = (candidates || []).filter(function (c) {
    return c && c.source === 'shiire' && c.price > 0 && !!c.date;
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
    sameLot, addToItems, mergeIntoExistingLot, itemsToCsv, parseCsv, parseMoney,
    normalizeDateStr, compareVersion, normalizeHistoryCandidates, shouldAutoApplyHistory,
    pickAutoHistoryCandidate, itemToSheetRow, sheetRowKey, diffForSync, takeSyncBatch };
}
if (typeof document === 'undefined') return;

// ---------- 保存 ----------

var loadWarning = '';
function loadJson(key, fallback, validate) {
  var raw = '';
  try { raw = GM_getValue(key, ''); } catch (e) { return fallback; }
  if (!raw) return fallback;
  try {
    var v = JSON.parse(raw);
    if (validate && !validate(v)) throw new Error('形式が不正');
    return v;
  } catch (e) {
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
  editingId: null,
  editDraft: null,
  tokensLeft: null,
  lookupQueue: [],
  lookupBusy: false,
  lookupRunningId: null,
  historyQueue: [],
  historyBusy: false,
  historyRunningId: null,
  historyCache: {},   // セッション内キャッシュ: key -> candidates
  idSeq: 0,
  sheetGasUrl: '',    // スプシ連携用GASのURL
  sheetLink: '',      // スプレッドシート本体のURL（ボタン用）
  synced: loadJson(KEYS.synced, {}, function (v) { return v && typeof v === 'object' && !Array.isArray(v); }),
};
try { state.gasUrl = GM_getValue(KEYS.gas, '') || ''; } catch (e) {}
try { state.sheetGasUrl = GM_getValue(KEYS.sheetGas, '') || ''; } catch (e) {}
try { state.sheetLink = GM_getValue(KEYS.sheetLink, '') || ''; } catch (e) {}
state.idSeq = state.items.reduce(function (m, it) { return Math.max(m, it.id || 0); }, 0);
// 取得中状態はキューと一緒に消えるので、起動時に未取得へ戻す
state.items.forEach(function (it) {
  if (it.lookupStatus === 'pending') it.lookupStatus = 'none';
  if (it.historyStatus === 'pending') it.historyStatus = 'none';
});

function persist() {
  saveJson(KEYS.items, state.items);
  saveJson(KEYS.cache, state.cache);
  scheduleSync();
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
        if (v && typeof v === 'object' && !Array.isArray(v)) { state.synced = v; renderSyncStatus(); }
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

// キャッシュを空欄だけに反映。名前とASINがそろったら true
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
  return false;
}

function queueLookup(item, opts) {
  opts = opts || {};
  if (!item.jan) return;
  if (!opts.force && applyCache(item)) { persist(); render(); return; }
  if (!state.gasUrl) { item.lookupStatus = (item.name && item.asin) ? 'ok' : 'none'; render(); return; }
  if (!opts.force && !opts.retry
      && (item.lookupStatus === 'pending' || item.lookupStatus === 'candidates'
        || item.lookupStatus === 'failed')) return;
  if (state.lookupRunningId === item.id) return;
  if (state.lookupQueue.some(function (q) { return q.id === item.id; })) return;
  item.lookupStatus = 'pending';
  state.lookupQueue.push({ id: item.id, force: !!opts.force });
  render();
  pumpQueue();
}

function pumpQueue() {
  if (state.lookupBusy) return;
  var job = state.lookupQueue.shift();
  if (!job) return;
  var item = findItem(job.id);
  if (!item) { pumpQueue(); return; }
  state.lookupBusy = true;
  state.lookupRunningId = job.id;
  var done = function () {
    state.lookupBusy = false;
    state.lookupRunningId = null;
    persist(); render(); pumpQueue();
  };
  lookupItem(item, job.force).then(done, done);
}

function lookupItem(item, force) {
  if (!force && applyCache(item)) return Promise.resolve();
  var jan = item.jan;
  var nameAtStart = item.name, asinAtStart = item.asin;
  item.lookupStatus = 'pending';
  // 取得中にJANが変わった/行が消えたら反映しない。手で直した名前・ASINも上書きしない
  var stillValid = function () { return findItem(item.id) === item && item.jan === jan; };
  var applyNameAsin = function (name, asin) {
    if (name && item.name === nameAtStart) item.name = name;
    if (asin && item.asin === asinAtStart) item.asin = asin;
    state.cache[jan] = { name: item.name, asin: item.asin };
  };
  return gasGet({ action: 'keepa', domain: '5', stats: '180', history: '1',
      buybox: '1', rating: '1', code: jan })
    .then(function (body) {
      if (!stillValid()) return null;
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
        if (item.name !== nameAtStart || item.asin !== asinAtStart) {
          item.lookupStatus = 'ok'; item.candidates = [];
        } else {
          item.candidates = products.map(function (p) { return { asin: p.asin, title: p.title || '' }; });
          item.lookupStatus = 'candidates';
        }
        return null;
      }
      // Keepaに無いJANは商品名検索へ回す
      return gasGet({ action: 'janname', code: jan }).then(function (found) {
        if (!stillValid()) return;
        var name = found.name || found.term || '';
        if (/^\d+$/.test(name)) name = '';   // 検索語としてJAN自体が返った場合は商品名にしない
        if (found.asin) {
          applyNameAsin(name, found.asin);
          item.lookupStatus = 'ok'; item.candidates = [];
          queueHistory(item, false);
        } else if (name) {
          applyNameAsin(name, '');
          item.lookupStatus = 'ok'; item.candidates = [];
          queueHistory(item, false);
        } else {
          item.lookupStatus = 'failed';
        }
      });
    })
    .catch(function (e) {
      if (!stillValid()) return;
      item.lookupStatus = 'failed';
      toast('取得失敗（JAN ' + jan + '）: ' + e.message);
    });
}

// ---------- 購入履歴参照 ----------

function historyKey(item) {
  return [item.jan || '', item.asin || '', item.name || ''].join('|');
}

function queueHistory(item, force) {
  if (!state.gasUrl) return;
  if (!item.jan && !item.asin && !item.name) return;
  var key = historyKey(item);
  if (!force && item.historyKey === key
      && (item.historyStatus === 'ok' || item.historyStatus === 'pending')) return;
  if (state.historyRunningId === item.id) return;
  if (state.historyQueue.some(function (q) { return q.id === item.id; })) return;
  if (!force && state.historyCache[key]) {
    applyHistoryCandidates(item, key, state.historyCache[key]);
    return;
  }
  item.historyStatus = 'pending';
  state.historyQueue.push({ id: item.id, key: key, force: !!force });
  render();
  pumpHistoryQueue();
}

function pumpHistoryQueue() {
  if (state.historyBusy) return;
  var job = state.historyQueue.shift();
  if (!job) return;
  var item = findItem(job.id);
  if (!item) { pumpHistoryQueue(); return; }
  // 待っている間に商品名・ASINが埋まっていたら、今の内容で問い合わせる
  job.key = historyKey(item);
  state.historyBusy = true;
  state.historyRunningId = job.id;
  var done = function () {
    state.historyBusy = false;
    state.historyRunningId = null;
    // 取得中に商品名・ASINが埋まって結果が捨てられたら、新しい内容で取り直す
    // （以前はここで再取得されず「購入履歴を確認中…」のまま止まっていた）
    var cur = findItem(job.id);
    if (cur && cur.historyStatus === 'pending' && historyKey(cur) !== job.key) {
      cur.historyStatus = 'none';
      queueHistory(cur, false);
    }
    persist(); render(); pumpHistoryQueue();
  };
  fetchHistory(item, job).then(done, done);
}

function fetchHistory(item, job) {
  var params = {};
  if (item.jan) params.jan = item.jan;
  if (item.asin) params.asin = item.asin;
  if (item.name) params.name = item.name;
  var stillValid = function () {
    return findItem(item.id) === item && historyKey(item) === job.key;
  };
  // まず新action=history（仕入れ全行＋領収書=Gmail）。未対応GASは echo を返すので
  // その場合は既存の action=sku（仕入れシート、SKU有りのみ）へフォールバック
  return gasGet(Object.assign({ action: 'history' }, params))
    .then(function (body) {
      if (Array.isArray(body.candidates)) return body;
      return gasGet(Object.assign({ action: 'sku' }, params));
    })
    .then(function (body) {
      var candidates = normalizeHistoryCandidates(body);
      state.historyCache[job.key] = candidates;
      if (!stillValid()) return;
      applyHistoryCandidates(item, job.key, candidates);
    })
    .catch(function () {
      if (!stillValid()) return;
      item.historyStatus = 'failed';
      item.historyKey = job.key;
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
    persist(); render();
  }
}

function historyCandidateLabel(c) {
  if (c.source === 'receipt') {
    return '[領収書(Gmail)] ' + (c.date || '日付不明') + ' 合計' + yen(c.price)
      + (c.mall ? ' ' + c.mall : '') + (c.shop ? '/' + c.shop : '')
      + (c.orderNo ? ' 注文' + c.orderNo : '') + ' ※注文合計';
  }
  return '[仕入れ] ' + (c.date || '日付不明') + ' ' + yen(c.price)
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
  if (cand.date) item.purchaseDate = cand.date;
  if (cand.price > 0) item.unitPrice = Math.min(MAX_PRICE, Math.floor(cand.price));
  item.priceNote = cand.source === 'receipt' ? '領収書の注文合計' : '';
  item.autoHistoryEligible = false;
  item.updatedAt = new Date().toISOString();
  var merged = mergeIntoExistingLot(state.items, item);
  persist(); render();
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

var sync = { timer: null, timerAt: 0, busy: false, failCount: 0, lastAt: null, lastError: '' };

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

function pendingSyncCount() {
  var d = diffForSync(state.items, state.synced);
  return d.upserts.length + d.deletes.length;
}

function flushSync() {
  clearTimeout(sync.timer);
  sync.timer = null;
  if (!state.sheetGasUrl) { renderSyncStatus(); return; }
  if (sync.busy) { scheduleSync(); return; }
  var diff = diffForSync(state.items, state.synced);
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
    saveJson(KEYS.synced, state.synced);
    if (body.sheetUrl) setSheetLink(body.sheetUrl);
    sync.failCount = 0;
    sync.lastError = '';
    sync.lastAt = new Date();
  }).catch(function (e) {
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
        saveJson(KEYS.synced, state.synced);
        state.sheetLink = '';
      }
      state.sheetGasUrl = url;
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
  saveJson(KEYS.synced, state.synced);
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
  state.synced = {};
  saveJson(KEYS.synced, state.synced);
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
    '.table-wrap{overflow-x:auto}',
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
  // IMEオンでスキャンされた場合、変換確定後に全角数字を救済して追加する
  els.scanJan.addEventListener('compositionend', function () {
    var jan = toCheckedJan(els.scanJan.value);
    if (jan) { els.scanJan.value = jan; addScan(); }
  });
  var scan = h('section', {},
    h('h2', { text: 'スキャンして追加' }),
    h('div', { class: 'row' },
      h('label', { style: 'flex:1;min-width:220px' }, 'JANコード', els.scanJan),
      h('label', {}, '数量', els.scanQty),
      h('label', {}, '金額（1個）', els.scanPrice),
      h('label', {}, '購入日', els.scanDate),
      h('button', { text: '追加', onclick: addScan })),
    h('div', { class: 'hint', text: 'バーコードスキャナーで連続スキャンすると数量が蓄積されます。ものが多いときは数量を手打ちして1回スキャンしてください（数量は追加後に1に戻ります）。同じJAN・購入日・金額は合算、違うロットは別行になります。購入日・金額を未指定でスキャンすると、購入履歴（仕入れシート／Gmail領収書）を自動で調べ、仕入れシートの記録があれば購入日・金額を自動で反映します（複数あればスキャン日以前で最新のもの。他の候補にはクリックで差し替え可）。領収書は注文合計のため、クリックした場合のみ反映します。' }));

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
  els.search.addEventListener('input', function () { state.search = els.search.value.trim(); renderList(); });
  els.file = h('input', { type: 'file', accept: '.csv,text/csv', style: 'display:none' });
  els.file.addEventListener('change', importCsv);
  els.totals = h('div', { class: 'totals' });
  els.tbody = h('tbody');
  els.sheetBtnList = h('a', sheetLinkAttrs());
  var list = h('section', {},
    h('h2', { text: '在庫一覧' }),
    h('div', { class: 'row' }, els.search, els.totals, els.sheetBtnList,
      h('button', { class: 'sub', text: 'CSV書き出し', onclick: exportCsv }),
      h('button', { class: 'sub', text: 'CSV取り込み', onclick: function () { els.file.click(); } }),
      els.file),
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
      if (!a || a === document.body || (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && tag !== 'BUTTON')) {
        els.scanJan.focus();
      }
    }, 60);
  });
  document.addEventListener('click', function (ev) {
    if (coarsePointer) return;
    if (window.getSelection && String(window.getSelection())) return;
    var t = ev.target;
    if (t && t.closest && t.closest('input,select,textarea,button,a,label,option')) return;
    els.scanJan.focus();
  });

  // スキャナーの高速入力（数字の連続+Enter）を、フォーカス先に関係なく拾う。
  // 人の打鍵との区別は間隔（50ms未満の連続）で行い、入り込んだ数字は元の値に戻す
  var burst = { s: '', t: 0, target: null, before: null, beforeIndex: -1 };
  document.addEventListener('keydown', function (ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.target === els.scanJan) return;
    var now = performance.now();
    if (now - burst.t > 50) {
      burst.s = '';
      burst.target = ev.target;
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
  state.items.forEach(function (it) {
    if (it.jan && it.lookupStatus === 'none' && (!it.name || !it.asin)) queueLookup(it, {});
    if ((it.jan || it.asin || it.name) && (!it.historyStatus || it.historyStatus === 'none')) {
      queueHistory(it, false);
    }
  });
}

function render() {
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

// 再描画で編集中・入力中の内容を失わないよう退避/復元する
function captureEditDraft() {
  if (state.editingId == null || !els.tbody) return;
  var fields = els.tbody.querySelectorAll('[data-edit-field]');
  if (!fields.length) return;
  var values = {};
  fields.forEach(function (f) { values[f.getAttribute('data-edit-field')] = f.value; });
  state.editDraft = { id: state.editingId, values: values };
}

function renderList() {
  if (!els.tbody) return;
  captureEditDraft();
  var active = document.activeElement;
  var preserveKey = active && active.getAttribute ? active.getAttribute('data-preserve') : null;
  var preserveValue = preserveKey ? active.value : null;
  var preserveStart = preserveKey && typeof active.selectionStart === 'number' ? active.selectionStart : null;

  var q = state.search.toLowerCase();
  var shown = state.items.filter(function (it) {
    if (!q) return true;
    return (it.name || '').toLowerCase().indexOf(q) >= 0
      || (it.asin || '').toLowerCase().indexOf(q) >= 0
      || (it.jan || '').indexOf(q) >= 0;
  });
  var totalQty = 0, totalAmt = 0;
  state.items.forEach(function (it) {
    totalQty += it.quantity;
    if (it.unitPrice != null) totalAmt += it.unitPrice * it.quantity;
  });
  els.totals.textContent = '総数量 ' + totalQty.toLocaleString('ja-JP') + ' / 総金額 ' + yen(totalAmt);

  els.tbody.innerHTML = '';
  if (!shown.length) {
    els.tbody.appendChild(h('tr', {}, h('td', { colspan: '7', class: 'hint',
      text: state.items.length ? '検索に一致する行がありません。' : 'まだ在庫がありません。JANをスキャンしてください。' })));
  } else {
    shown.forEach(function (it) {
      els.tbody.appendChild(state.editingId === it.id ? editRow(it) : itemRow(it));
    });
  }

  if (preserveKey) {
    var restored = els.tbody.querySelector('[data-preserve="' + preserveKey + '"]');
    if (restored) {
      restored.value = preserveValue;
      restored.focus();
      if (preserveStart != null && restored.setSelectionRange) {
        try { restored.setSelectionRange(preserveStart, preserveStart); } catch (e) {}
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
      var c = it.candidates[Number(sel.value)];
      if (!c) return;
      it.name = c.title || it.name; it.asin = c.asin;
      it.lookupStatus = 'ok'; it.candidates = [];
      state.cache[it.jan] = { name: it.name, asin: it.asin };
      persist(); render(); els.scanJan.focus();
      queueHistory(it, false);
    });
    nameCell.appendChild(sel);
  }
  nameCell.appendChild(historyCell(it));

  var qtyInput = h('input', { type: 'number', value: String(it.quantity), min: '0',
    'data-preserve': 'qty-' + it.id });
  qtyInput.addEventListener('change', function () {
    if (qtyInput.value === '') { render(); return; }
    var v = Math.min(MAX_QTY, Math.max(0, Math.floor(Number(qtyInput.value) || 0)));
    it.quantity = v; it.updatedAt = new Date().toISOString();
    persist(); render();
  });

  var actions = h('td', {},
    h('button', { class: 'sub small', text: '編集', onclick: function () {
      state.editingId = it.id; state.editDraft = null; renderList();
    } }),
    ' ',
    h('button', { class: 'danger small', text: '削除', onclick: function () {
      if (!confirm('この行を削除しますか？')) return;
      state.items = state.items.filter(function (x) { return x.id !== it.id; });
      state.lookupQueue = state.lookupQueue.filter(function (q) { return q.id !== it.id; });
      state.historyQueue = state.historyQueue.filter(function (q) { return q.id !== it.id; });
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
    h('td', { text: it.unitPrice == null ? '—' : yen(it.unitPrice * it.quantity) }),
    actions);
}

function adjust(it, delta) {
  it.quantity = Math.min(MAX_QTY, Math.max(0, it.quantity + delta));
  it.updatedAt = new Date().toISOString();
  persist(); render(); els.scanJan.focus();
}

function editRow(it) {
  var draft = (state.editDraft && state.editDraft.id === it.id) ? state.editDraft.values : {};
  var val = function (key, fallback) { return draft[key] != null ? draft[key] : fallback; };
  var f = {
    name: h('input', { type: 'text', value: val('name', it.name || ''), style: 'width:100%',
      'data-edit-field': 'name', 'data-preserve': 'edit-' + it.id + '-name' }),
    asin: h('input', { type: 'text', value: val('asin', it.asin || ''), style: 'width:120px',
      'data-edit-field': 'asin', 'data-preserve': 'edit-' + it.id + '-asin' }),
    jan: h('input', { type: 'text', value: val('jan', it.jan || ''), style: 'width:150px',
      'data-edit-field': 'jan', 'data-preserve': 'edit-' + it.id + '-jan' }),
    date: h('input', { type: 'date', value: val('date', it.purchaseDate || todayStr()),
      'data-edit-field': 'date', 'data-preserve': 'edit-' + it.id + '-date' }),
    price: h('input', { type: 'number', value: val('price', it.unitPrice == null ? '' : String(it.unitPrice)),
      min: '0', style: 'width:110px', 'data-edit-field': 'price', 'data-preserve': 'edit-' + it.id + '-price' }),
    qty: h('input', { type: 'number', value: val('qty', String(it.quantity)), min: '0', style: 'width:80px',
      'data-edit-field': 'qty', 'data-preserve': 'edit-' + it.id + '-qty' }),
  };
  Object.keys(f).forEach(function (k) {
    f[k].addEventListener('input', captureEditDraft);
  });
  return h('tr', {},
    h('td', {}, f.name),
    h('td', {}, f.asin, h('br'), f.jan),
    h('td', {}, f.date),
    h('td', {}, f.price),
    h('td', {}, f.qty),
    h('td', { text: '—' }),
    h('td', {},
      h('button', { class: 'small', text: '保存', onclick: function () {
        var janRaw = f.jan.value.trim();
        var jan = janRaw ? toCheckedJan(janRaw) : '';
        if (janRaw && !jan) { toast('JANの検算が合いません。保存しませんでした。'); return; }
        var price = f.price.value === '' ? null : parseMoney(f.price.value);
        if (price != null && (isNaN(price) || price < 0 || price > MAX_PRICE)) {
          toast('金額が不正です。保存しませんでした。'); return;
        }
        var janChanged = jan !== it.jan;
        var dateChanged = (f.date.value || todayStr()) !== it.purchaseDate;
        var priceChanged = (price == null ? null : Math.floor(price)) !== it.unitPrice;
        it.name = f.name.value.trim();
        it.asin = f.asin.value.trim().toUpperCase();
        it.jan = jan;
        it.purchaseDate = f.date.value || todayStr();
        it.unitPrice = price == null ? null : Math.floor(price);
        it.quantity = Math.min(MAX_QTY, Math.max(0, Math.floor(Number(f.qty.value) || 0)));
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
        } else if (it.name || it.asin) {
          it.lookupStatus = 'ok';
        }
        if (it.jan && it.name) state.cache[it.jan] = { name: it.name, asin: it.asin };
        it.updatedAt = new Date().toISOString();
        state.editingId = null;
        state.editDraft = null;
        var merged = mergeIntoExistingLot(state.items, it);
        persist(); render(); els.scanJan.focus();
        if (merged) toast('同一ロットの行に合算しました。');
        var target = merged || it;
        if (target.jan && (!target.name || !target.asin)) queueLookup(target, {});
        if (janChanged) queueHistory(target, false);
      } }),
      ' ',
      h('button', { class: 'sub small', text: '取消', onclick: function () {
        state.editingId = null; state.editDraft = null; renderList(); els.scanJan.focus();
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
  var qty = Math.floor(Number(els.scanQty.value) || 1);
  var price = els.scanPrice.value === '' ? null : Math.floor(Number(els.scanPrice.value));
  if (qty < 1 || qty > MAX_QTY) { toast('数量は1〜' + MAX_QTY + 'で入力してください。'); return null; }
  if (price != null && (isNaN(price) || price < 0 || price > MAX_PRICE)) {
    toast('金額が不正です。'); return null;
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

function addScan() {
  var raw = els.scanJan.value.trim();
  if (!raw) return;
  var jan = toCheckedJan(raw);
  if (!jan) {
    toast('「' + raw + '」はJANの検算が合いません。追加しませんでした。');
    els.scanJan.select();
    return;
  }
  var p = scanParams();
  if (!p) return;
  var entry = newEntry({ jan: jan }, p);
  var result = addToItems(state.items, entry);
  els.scanJan.value = '';
  els.scanQty.value = '1';   // 大量数量のまま次の商品をスキャンする事故防止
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
  if (!jan) state.items.unshift(entry);
  if (jan && name && asin) state.cache[jan] = { name: name, asin: asin };
  els.mName.value = ''; els.mAsin.value = ''; els.mJan.value = '';
  els.scanQty.value = '1';
  persist(); render(); els.scanJan.focus();
  if (result.item.jan && result.item.lookupStatus === 'none') queueLookup(result.item, {});
  queueHistory(result.item, false);
}

function saveGas() {
  var url = extractGasUrl(els.gasInput.value);
  if (!url) { toast('GAS URLとして読み取れませんでした。'); return; }
  state.gasUrl = url;
  els.gasInput.value = '';
  persistGas(); render();
  toast('GAS URLを保存しました。');
  fetchAllMissing(true);
  state.items.forEach(function (it) {
    if (it.historyStatus !== 'ok') queueHistory(it, false);
  });
}

function clearGas() {
  state.gasUrl = '';
  state.lookupQueue = [];
  state.historyQueue = [];
  state.items.forEach(function (it) {
    if (it.lookupStatus === 'pending') it.lookupStatus = 'none';
    if (it.historyStatus === 'pending') it.historyStatus = 'none';
  });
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

function importCsv() {
  var file = els.file.files && els.file.files[0];
  els.file.value = '';
  if (!file) return;
  file.arrayBuffer().then(function (buf) {
    var text = new TextDecoder('utf-8').decode(buf);
    if (text.indexOf('\uFFFD') >= 0) {
      // Excel保存のShift_JIS CSVを救済
      try { text = new TextDecoder('shift_jis').decode(buf); } catch (e) {}
    }
    var rows = parseCsv(text);
    if (!rows.length) { toast('CSVが空です。'); return; }
    var head = rows[0].map(function (s) { return s.trim(); });
    var col = function (names) {
      for (var i = 0; i < names.length; i++) {
        var idx = head.indexOf(names[i]);
        if (idx >= 0) return idx;
      }
      return -1;
    };
    var ci = { name: col(['商品名', 'name']), asin: col(['ASIN', 'asin']),
      jan: col(['JAN', 'jan', 'JANコード']), date: col(['購入日', 'purchaseDate']),
      price: col(['金額', 'unitPrice', '仕入値']), qty: col(['数量', 'quantity']) };
    var hasHead = ci.name >= 0 || ci.jan >= 0 || ci.asin >= 0;
    // 書き出したCSVの再取り込みで数量が倍にならないよう、置き換え/追加を選ばせる
    var replace = confirm('CSVを取り込みます。\nOK: 現在の在庫と置き換える（数量はCSV通り）\n'
      + 'キャンセル: 現在の在庫に追加する（同一ロットは合算）');
    try { GM_setValue(KEYS.items + '.backup', JSON.stringify(state.items)); } catch (e) {}
    if (replace) state.items = [];
    var added = 0, skipped = 0;
    rows.slice(hasHead ? 1 : 0).forEach(function (r) {
      var get = function (idx, fallbackIdx) {
        // ヘッダーがあるCSVでは、無い列を固定位置で誤読しない
        var i = hasHead ? idx : fallbackIdx;
        return i >= 0 && r[i] != null ? String(r[i]).trim() : '';
      };
      var name = get(ci.name, 0).replace(/^'([=+\-@])/, '$1');
      var janRaw = get(ci.jan, 2);
      var jan = janRaw ? toCheckedJan(janRaw) : '';
      var price = parseMoney(get(ci.price, 4));
      var qtyRaw = get(ci.qty, 5);
      var qty = qtyRaw === '' ? 0 : Number(toHalfWidthDigits(qtyRaw).replace(/,/g, ''));
      if (isNaN(price) || isNaN(qty) || qty < 0 || qty > MAX_QTY
          || (price != null && (price < 0 || price > MAX_PRICE))) {
        skipped++;
        return;
      }
      var entry = newEntry({
        name: name,
        asin: get(ci.asin, 1).toUpperCase(),
        jan: jan,
        lookupStatus: (name && get(ci.asin, 1)) ? 'ok' : 'none',
        autoHistoryEligible: false,
      }, {
        quantity: Math.floor(qty),
        unitPrice: price == null ? null : Math.floor(price),
        purchaseDate: normalizeDateStr(get(ci.date, 3)) || todayStr(),
      });
      if (!entry.name && !entry.asin && !entry.jan) { skipped++; return; }
      if (entry.jan) {
        addToItems(state.items, entry);
        if (entry.name && entry.asin) state.cache[entry.jan] = { name: entry.name, asin: entry.asin };
      } else state.items.unshift(entry);
      added++;
    });
    persist(); render(); els.scanJan.focus();
    toast('CSVから' + added + '行を取り込みました'
      + (skipped ? '（不正な' + skipped + '行をスキップ）' : '')
      + (replace ? '（置き換え）' : '（追加）') + '。');
  }).catch(function (e) {
    toast('CSVを読み取れませんでした: ' + (e && e.message ? e.message : ''));
  });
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
