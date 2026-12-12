// ==UserScript==
// @name         棚卸し・在庫管理
// @namespace    https://taka5318.github.io/inventory-scanner/
// @version      1.0.0
// @description  JANバーコードを連続スキャンして数量を蓄積する棚卸し・在庫管理。商品名/ASINはASINスキャナーと同じGAS経由で取得します（GAS URLは各自設定）。
// @author       Muse
// @match        https://taka5318.github.io/inventory-scanner/*
// @match        https://taka5318.github.io/mercari-shops-scripts/inventory.html*
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      script.google.com
// @connect      raw.githubusercontent.com
// @run-at       document-idle
// ==/UserScript==

(function () {
'use strict';

var VERSION = '1.0.0';
var RAW_URL = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/inventory.user.js';
var KEYS = { items: 'inv.items.v1', cache: 'inv.janCache.v1', gas: 'inv.gasUrl.v1' };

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
  return c;
}

// スキャン入力を検算済みJANにする。駄目なら ''
function toCheckedJan(raw) {
  var code = normalizeCode(String(raw || '').replace(/[\s-]/g, ''));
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
      items[i].quantity += entry.quantity;
      items[i].updatedAt = entry.updatedAt;
      return { item: items[i], merged: true };
    }
  }
  items.unshift(entry);
  return { item: entry, merged: false };
}

function csvEscape(v) {
  var s = v == null ? '' : String(v);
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

// クォート対応の簡易CSVパース → 行配列（文字列配列の配列）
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
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

function compareVersion(a, b) {
  var pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
    var d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isValidGtin, normalizeCode, toCheckedJan, extractGasUrl,
    sameLot, addToItems, itemsToCsv, parseCsv, compareVersion };
}
if (typeof document === 'undefined') return;

// ---------- 保存 ----------

function loadJson(key, fallback) {
  try {
    var v = GM_getValue(key, '');
    return v ? JSON.parse(v) : fallback;
  } catch (e) { return fallback; }
}
function saveJson(key, value) { try { GM_setValue(key, JSON.stringify(value)); } catch (e) {} }

var state = {
  items: loadJson(KEYS.items, []),
  cache: loadJson(KEYS.cache, {}),
  gasUrl: '',
  search: '',
  editingId: null,
  tokensLeft: null,
  lookupQueue: [],
  lookupBusy: false,
};
try { state.gasUrl = GM_getValue(KEYS.gas, '') || ''; } catch (e) {}

function persist() {
  saveJson(KEYS.items, state.items);
  saveJson(KEYS.cache, state.cache);
}
function persistGas() { try { GM_setValue(KEYS.gas, state.gasUrl); } catch (e) {} }

function nextId() {
  return state.items.reduce(function (m, it) { return Math.max(m, it.id || 0); }, 0) + 1;
}
function todayStr() {
  var d = new Date();
  var p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function yen(n) { return n == null ? '—' : '¥' + Number(n).toLocaleString('ja-JP'); }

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

function gasGet(params) {
  return new Promise(function (resolve, reject) {
    if (!state.gasUrl) { reject(new Error('GAS URLが未設定です')); return; }
    var url = state.gasUrl + (state.gasUrl.indexOf('?') >= 0 ? '&' : '?')
      + new URLSearchParams(params).toString();
    GM_xmlhttpRequest({
      method: 'GET', url: url, timeout: 30000,
      onload: function (res) {
        if (res.status < 200 || res.status >= 300) { reject(new Error('GAS HTTP ' + res.status)); return; }
        var body;
        try { body = JSON.parse(res.responseText); }
        catch (e) { reject(new Error('GASの応答が不正です')); return; }
        if (!body.ok) { reject(new Error(body.error || 'GASで取得に失敗しました')); return; }
        resolve(body);
      },
      onerror: function () { reject(new Error('GASに接続できませんでした')); },
      ontimeout: function () { reject(new Error('GASがタイムアウトしました')); },
    });
  });
}

function applyCache(item) {
  var c = state.cache[item.jan];
  if (!c) return false;
  if (c.name) item.name = c.name;
  if (c.asin) item.asin = c.asin;
  item.lookupStatus = 'ok';
  item.candidates = [];
  return true;
}

function queueLookup(item, force) {
  if (!item.jan) return;
  if (!force && applyCache(item)) { persist(); render(); return; }
  if (!state.gasUrl) { item.lookupStatus = item.name ? 'ok' : 'none'; render(); return; }
  if (state.lookupQueue.some(function (q) { return q.id === item.id; })) return;
  item.lookupStatus = 'pending';
  state.lookupQueue.push({ id: item.id, force: !!force });
  render();
  pumpQueue();
}

function pumpQueue() {
  if (state.lookupBusy) return;
  var job = state.lookupQueue.shift();
  if (!job) return;
  var item = state.items.find(function (it) { return it.id === job.id; });
  if (!item) { pumpQueue(); return; }
  state.lookupBusy = true;
  lookupItem(item, job.force).then(function () {
    state.lookupBusy = false;
    persist(); render(); pumpQueue();
  });
}

function lookupItem(item, force) {
  if (!force && applyCache(item)) return Promise.resolve();
  item.lookupStatus = 'pending';
  return gasGet({ action: 'keepa', domain: '5', stats: '180', history: '1',
      buybox: '1', rating: '1', code: item.jan })
    .then(function (body) {
      var data = body.data || {};
      if (typeof data.tokensLeft === 'number') state.tokensLeft = data.tokensLeft;
      var products = (data.products || []).filter(function (p) { return p && p.asin; });
      if (products.length === 1) {
        item.name = products[0].title || item.name;
        item.asin = products[0].asin;
        item.lookupStatus = 'ok'; item.candidates = [];
        state.cache[item.jan] = { name: item.name, asin: item.asin };
        return null;
      }
      if (products.length > 1) {
        item.candidates = products.map(function (p) { return { asin: p.asin, title: p.title || '' }; });
        item.lookupStatus = 'candidates';
        return null;
      }
      // Keepaに無いJANは商品名検索へ回す
      return gasGet({ action: 'janname', code: item.jan }).then(function (found) {
        var name = found.name || found.term || '';
        if (found.asin) {
          item.asin = found.asin;
          if (name) item.name = name;
          item.lookupStatus = 'ok'; item.candidates = [];
          state.cache[item.jan] = { name: item.name, asin: item.asin };
        } else if (name) {
          item.name = name;
          item.lookupStatus = 'ok'; item.candidates = [];
          state.cache[item.jan] = { name: name, asin: '' };
        } else {
          item.lookupStatus = 'failed';
        }
      });
    })
    .catch(function (e) {
      item.lookupStatus = 'failed';
      toast('取得失敗（JAN ' + item.jan + '）: ' + e.message);
    });
}

// ---------- 画面 ----------

var els = {};
var toastTimer = null;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { els.toast.hidden = true; }, 4000);
}

function buildUi() {
  document.title = '棚卸し・在庫管理';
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
    'table{width:100%;border-collapse:collapse;font-size:14px}',
    'th,td{border-bottom:1px solid #e3e3e3;padding:8px 6px;text-align:left;vertical-align:top}',
    'th{font-size:12px;color:#555}.mono{font-family:ui-monospace,monospace;font-size:12px}',
    '.qty{display:flex;gap:4px;align-items:center}.qty input{width:64px;text-align:center;padding:4px}',
    '.status{font-size:11px;color:#666}.status.failed{color:#b00020}.status.candidates{color:#9a6200}',
    '#toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#222;color:#fff;',
    'padding:10px 18px;border-radius:8px;font-size:14px;z-index:99;max-width:90vw}',
    '.hint{font-size:12px;color:#666;margin-top:6px}',
    '@media(max-width:700px){th:nth-child(3),td:nth-child(3){display:none}}',
  ].join('\n') });
  document.head.innerHTML = '';
  document.head.appendChild(h('meta', { charset: 'utf-8' }));
  document.head.appendChild(h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }));
  document.head.appendChild(style);
  document.body.innerHTML = '';

  els.updateBtn = h('button', { class: 'sub small', text: '更新を確認', onclick: checkUpdate });
  els.updateNote = h('span', { class: 'ver' });
  var header = h('header', {},
    h('h1', { text: '棚卸し・在庫管理' }),
    h('span', { class: 'ver', text: 'v' + VERSION }),
    els.updateBtn, els.updateNote);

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
      h('button', { class: 'sub', text: '未取得をまとめて取得', onclick: fetchAllMissing })),
    h('div', { class: 'hint' },
      'GAS URLはこの端末のTampermonkey内だけに保存され、画面には表示されません。', els.tokens));

  // スキャン
  els.scanJan = h('input', { id: 'scan-jan', type: 'text', inputmode: 'numeric',
    placeholder: 'JANをスキャン（または入力してEnter）', autocomplete: 'off' });
  els.scanQty = h('input', { type: 'number', value: '1', min: '1', style: 'width:90px' });
  els.scanPrice = h('input', { type: 'number', min: '0', placeholder: '未入力可', style: 'width:130px' });
  els.scanDate = h('input', { type: 'date', value: todayStr() });
  els.scanJan.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') { ev.preventDefault(); addScan(); }
  });
  var scan = h('section', {},
    h('h2', { text: 'スキャンして追加' }),
    h('div', { class: 'row' },
      h('label', { style: 'flex:1;min-width:220px' }, 'JANコード', els.scanJan),
      h('label', {}, '数量', els.scanQty),
      h('label', {}, '金額（1個）', els.scanPrice),
      h('label', {}, '購入日', els.scanDate),
      h('button', { text: '追加', onclick: addScan })),
    h('div', { class: 'hint', text: 'バーコードスキャナーで連続スキャンすると数量が蓄積されます。ものが多いときは数量を手打ちして1回スキャンしてください。同じJAN・購入日・金額は合算、違うロットは別行になります。' }));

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
  var list = h('section', {},
    h('h2', { text: '在庫一覧' }),
    h('div', { class: 'row' }, els.search, els.totals,
      h('button', { class: 'sub', text: 'CSV書き出し', onclick: exportCsv }),
      h('button', { class: 'sub', text: 'CSV取り込み', onclick: function () { els.file.click(); } }),
      els.file),
    h('table', {},
      h('thead', {}, h('tr', {},
        h('th', { text: '商品名' }), h('th', { text: 'ASIN / JAN' }), h('th', { text: '購入日' }),
        h('th', { text: '金額' }), h('th', { text: '数量' }), h('th', { text: '合計' }), h('th', { text: '操作' }))),
      els.tbody));

  els.toast = h('div', { id: 'toast', hidden: '' });
  document.body.appendChild(header);
  document.body.appendChild(h('main', {}, scan, settings, manual, list));
  document.body.appendChild(els.toast);

  // スキャン欄へフォーカス復帰（他の入力を触っていないとき）
  document.addEventListener('focusout', function (ev) {
    setTimeout(function () {
      var a = document.activeElement;
      var tag = a && a.tagName;
      if (!a || a === document.body || (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && tag !== 'BUTTON')) {
        els.scanJan.focus();
      }
    }, 60);
  });
  document.addEventListener('click', function (ev) {
    var tag = ev.target && ev.target.tagName;
    if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && tag !== 'BUTTON' && tag !== 'A' && tag !== 'LABEL') {
      els.scanJan.focus();
    }
  });

  // フォーカスが外れていても、スキャナーの高速入力+Enterを拾う
  var buf = '', bufAt = 0;
  document.addEventListener('keydown', function (ev) {
    var a = document.activeElement;
    var tag = a && a.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    var now = Date.now();
    if (now - bufAt > 300) buf = '';
    bufAt = now;
    if (/^\d$/.test(ev.key)) buf += ev.key;
    else if (ev.key === 'Enter' && buf.length >= 8) {
      els.scanJan.value = buf; buf = ''; addScan();
    } else if (ev.key.length === 1) buf = '';
  });

  render();
  els.scanJan.focus();
}

function render() {
  els.gasStatus.textContent = state.gasUrl
    ? 'GAS設定済み。JANから商品名・ASINを取得できます。'
    : 'GAS未設定です。蓄積と手入力は使えます。商品名・ASINの自動取得にはGAS URLを登録してください。';
  els.tokens.textContent = state.tokensLeft == null ? '' : ' Keepaトークン残り: ' + state.tokensLeft;
  renderList();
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

function renderList() {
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
    return;
  }
  shown.forEach(function (it) {
    els.tbody.appendChild(state.editingId === it.id ? editRow(it) : itemRow(it));
  });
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
    });
    nameCell.appendChild(sel);
  }

  var qtyInput = h('input', { type: 'number', value: String(it.quantity), min: '0' });
  qtyInput.addEventListener('change', function () {
    var v = Math.max(0, Math.floor(Number(qtyInput.value) || 0));
    it.quantity = v; it.updatedAt = new Date().toISOString();
    persist(); render();
  });

  var actions = h('td', {},
    h('button', { class: 'sub small', text: '編集', onclick: function () { state.editingId = it.id; renderList(); } }),
    ' ',
    h('button', { class: 'danger small', text: '削除', onclick: function () {
      if (!confirm('この行を削除しますか？')) return;
      state.items = state.items.filter(function (x) { return x.id !== it.id; });
      persist(); render(); els.scanJan.focus();
    } }));
  if (it.jan && it.lookupStatus !== 'pending') {
    actions.appendChild(document.createTextNode(' '));
    actions.appendChild(h('button', { class: 'sub small', text: '再取得', onclick: function () { queueLookup(it, true); } }));
  }

  return h('tr', {},
    nameCell,
    h('td', { class: 'mono' }, it.asin || '—', h('br'), it.jan || ''),
    h('td', { text: it.purchaseDate || '' }),
    h('td', { text: yen(it.unitPrice) }),
    h('td', {}, h('div', { class: 'qty' },
      h('button', { class: 'sub small', text: '−', onclick: function () { adjust(it, -1); } }),
      qtyInput,
      h('button', { class: 'sub small', text: '＋', onclick: function () { adjust(it, 1); } }))),
    h('td', { text: it.unitPrice == null ? '—' : yen(it.unitPrice * it.quantity) }),
    actions);
}

function adjust(it, delta) {
  it.quantity = Math.max(0, it.quantity + delta);
  it.updatedAt = new Date().toISOString();
  persist(); render(); els.scanJan.focus();
}

function editRow(it) {
  var f = {
    name: h('input', { type: 'text', value: it.name || '', style: 'width:100%' }),
    asin: h('input', { type: 'text', value: it.asin || '', style: 'width:120px' }),
    jan: h('input', { type: 'text', value: it.jan || '', style: 'width:150px' }),
    date: h('input', { type: 'date', value: it.purchaseDate || todayStr() }),
    price: h('input', { type: 'number', value: it.unitPrice == null ? '' : String(it.unitPrice), min: '0', style: 'width:110px' }),
    qty: h('input', { type: 'number', value: String(it.quantity), min: '0', style: 'width:80px' }),
  };
  return h('tr', {},
    h('td', {}, f.name),
    h('td', {}, f.asin, h('br'), f.jan),
    h('td', {}, f.date),
    h('td', {}, f.price),
    h('td', {}, f.qty),
    h('td', { text: '—' }),
    h('td', {},
      h('button', { class: 'small', text: '保存', onclick: function () {
        it.name = f.name.value.trim();
        it.asin = f.asin.value.trim().toUpperCase();
        var janRaw = f.jan.value.trim();
        it.jan = janRaw ? (toCheckedJan(janRaw) || janRaw) : '';
        it.purchaseDate = f.date.value || todayStr();
        it.unitPrice = f.price.value === '' ? null : Math.max(0, Math.floor(Number(f.price.value) || 0));
        it.quantity = Math.max(0, Math.floor(Number(f.qty.value) || 0));
        if (it.name || it.asin) it.lookupStatus = 'ok';
        it.updatedAt = new Date().toISOString();
        state.editingId = null;
        persist(); render(); els.scanJan.focus();
      } }),
      ' ',
      h('button', { class: 'sub small', text: '取消', onclick: function () {
        state.editingId = null; renderList(); els.scanJan.focus();
      } })));
}

// ---------- 操作 ----------

function scanParams() {
  return {
    quantity: Math.max(1, Math.floor(Number(els.scanQty.value) || 1)),
    unitPrice: els.scanPrice.value === '' ? null : Math.max(0, Math.floor(Number(els.scanPrice.value) || 0)),
    purchaseDate: els.scanDate.value || todayStr(),
  };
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
  var entry = { id: nextId(), jan: jan, name: '', asin: '', purchaseDate: p.purchaseDate,
    unitPrice: p.unitPrice, quantity: p.quantity, lookupStatus: 'none', candidates: [],
    updatedAt: new Date().toISOString() };
  var result = addToItems(state.items, entry);
  els.scanJan.value = '';
  persist(); render(); els.scanJan.focus();
  toast((result.merged ? '合算しました' : '追加しました') + '（JAN ' + jan + ' / 数量 ' + result.item.quantity + '）');
  if (!result.item.name || !result.item.asin) queueLookup(result.item, false);
}

function addManual() {
  var name = els.mName.value.trim();
  var asin = els.mAsin.value.trim().toUpperCase();
  var janRaw = els.mJan.value.trim();
  var jan = janRaw ? toCheckedJan(janRaw) : '';
  if (janRaw && !jan) { toast('JANの検算が合いません。'); return; }
  if (!name && !asin && !jan) { toast('商品名・ASIN・JANのどれかを入力してください。'); return; }
  var p = scanParams();
  var entry = { id: nextId(), jan: jan, name: name, asin: asin, purchaseDate: p.purchaseDate,
    unitPrice: p.unitPrice, quantity: p.quantity,
    lookupStatus: (name || asin) ? 'ok' : 'none', candidates: [],
    updatedAt: new Date().toISOString() };
  var result = jan ? addToItems(state.items, entry) : { item: entry, merged: false };
  if (!jan) state.items.unshift(entry);
  if (jan && name) state.cache[jan] = { name: name, asin: asin };
  els.mName.value = ''; els.mAsin.value = ''; els.mJan.value = '';
  persist(); render(); els.scanJan.focus();
  if (jan && (!result.item.name || !result.item.asin)) queueLookup(result.item, false);
}

function saveGas() {
  var url = extractGasUrl(els.gasInput.value);
  if (!url) { toast('GAS URLとして読み取れませんでした。'); return; }
  state.gasUrl = url;
  els.gasInput.value = '';
  persistGas(); render();
  toast('GAS URLを保存しました。');
  fetchAllMissing();
}

function clearGas() {
  state.gasUrl = '';
  persistGas(); render();
  toast('GAS URLを削除しました。');
}

function fetchAllMissing() {
  if (!state.gasUrl) { toast('先にGAS URLを登録してください。'); return; }
  var targets = state.items.filter(function (it) {
    return it.jan && it.lookupStatus !== 'pending' && it.lookupStatus !== 'candidates'
      && (!it.name || !it.asin);
  });
  if (!targets.length) { toast('未取得の行はありません。'); return; }
  targets.forEach(function (it) { queueLookup(it, false); });
  toast(targets.length + '件の取得を開始しました。');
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
  file.text().then(function (text) {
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
    var ci = { name: col(['商品名', 'name']), asin: col(['ASIN', 'asin']), jan: col(['JAN', 'jan']),
      date: col(['購入日', 'purchaseDate']), price: col(['金額', 'unitPrice']), qty: col(['数量', 'quantity']) };
    var hasHead = ci.name >= 0 || ci.jan >= 0 || ci.asin >= 0;
    var added = 0;
    rows.slice(hasHead ? 1 : 0).forEach(function (r) {
      var get = function (idx, fallbackIdx) {
        var i = idx >= 0 ? idx : fallbackIdx;
        return i >= 0 && r[i] != null ? String(r[i]).trim() : '';
      };
      var janRaw = get(ci.jan, 2);
      var entry = {
        id: nextId(),
        name: get(ci.name, 0),
        asin: get(ci.asin, 1).toUpperCase(),
        jan: janRaw ? (toCheckedJan(janRaw) || janRaw) : '',
        purchaseDate: get(ci.date, 3) || todayStr(),
        unitPrice: get(ci.price, 4) === '' ? null : Math.max(0, Math.floor(Number(get(ci.price, 4)) || 0)),
        quantity: Math.max(0, Math.floor(Number(get(ci.qty, 5)) || 0)),
        lookupStatus: 'none', candidates: [], updatedAt: new Date().toISOString(),
      };
      if (!entry.name && !entry.asin && !entry.jan) return;
      if (entry.name || entry.asin) entry.lookupStatus = 'ok';
      if (entry.jan) {
        addToItems(state.items, entry);
        if (entry.name) state.cache[entry.jan] = { name: entry.name, asin: entry.asin };
      } else state.items.unshift(entry);
      added++;
    });
    persist(); render(); els.scanJan.focus();
    toast('CSVから' + added + '行を取り込みました。');
  }).catch(function () { toast('CSVを読み取れませんでした。'); });
}

function checkUpdate() {
  els.updateNote.textContent = '確認中…';
  GM_xmlhttpRequest({
    method: 'GET', url: RAW_URL + '?t=' + Date.now(), timeout: 20000,
    onload: function (res) {
      var m = String(res.responseText || '').match(/@version\s+([0-9][0-9.]*)/);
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
  });
}

buildUi();
})();
