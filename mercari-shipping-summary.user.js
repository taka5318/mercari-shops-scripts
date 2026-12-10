// ==UserScript==
// @name Mercari Shops 発送待ちまとめ
// @namespace https://mercari-shops.com/
// @version 1.6.4
// @updateURL https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-shipping-summary.user.js
// @downloadURL https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-shipping-summary.user.js
// @description メルカリショップスの受注一覧で、発送待ちを購入者別・お届け先別にまとめて表示します。お届け先タブを開かなくても、裏でお届け先タブを読み込んで住所を自動取得します。「全画面で見る」ボタンで、購入者・配送先・個数・配送方法の一覧を全画面で見られます。ブラウザ内だけで動き、注文データを外部に送りません。
// @author Muse
// @match https://mercari-shops.com/seller/shops/*/orders*
// @grant none
// @run-at document-idle
// ==/UserScript==

(function () {
'use strict';

var STORE_KEY = 'ms-shipping-summary-v1';
var PANEL_ID = 'ms-shipping-summary-panel';
var SCRIPT_VERSION = '1.6.4';

function loadStore() {
try {
var s = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
if (!s.orders) s.orders = {};
return s;
} catch (e) { return { orders: {}};}
}
function saveStore(s) {
try { localStorage.setItem(STORE_KEY, JSON.stringify(s));} catch (e) {}
}
var store = loadStore();

function txt(el) { return (el && el.textContent? el.textContent: '').replace(/\s+/g, ' ').trim();}
function yen(n) { return '￥' + Number(n || 0).toLocaleString('ja-JP');}
function parseAmount(s) {
var m = String(s || '').replace(/[￥,\s]/g, '').match(/(\d+)/);
return m? parseInt(m[1], 10): 0;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms);});}

function shopIdFromUrl() {
var m = location.pathname.match(/\/seller\/shops\/([^\/]+)\//);
return m? m[1]: '';
}

// ---- parse the orders table on the current page ----
function parseTable(doc) {
doc = doc || document;
var table = doc.querySelector('table');
if (!table) return 0;
var ths = Array.prototype.slice.call(table.querySelectorAll('thead th'));
if (!ths.length) ths = Array.prototype.slice.call(table.querySelectorAll('tr th'));
var col = {};
ths.forEach(function (th, i) {
var t = txt(th);
if (t.indexOf('注文番号') >= 0) col.order = i;
else if (t.indexOf('購入日') >= 0) col.date = i;
else if (t.indexOf('購入者') >= 0) col.buyer = i;
else if (t.indexOf('購入金額') >= 0) col.amount = i;
else if (t.indexOf('注文商品') >= 0) col.items = i;
else if (t.indexOf('発送状況') >= 0) col.shipping = i;
else if (t.indexOf('配送方法') >= 0) col.method = i;
else if (t.indexOf('お届け先') >= 0) col.dest = i;
else if (t.indexOf('ステータス') >= 0) col.status = i;
});
if (col.order === undefined) return 0;

var rows = table.querySelectorAll('tbody tr');
var n = 0;
rows.forEach(function (tr) {
var tds = tr.querySelectorAll('td');
if (!tds.length || tds.length <= col.order) return;
if (txt(tr).indexOf('注文はありません') >= 0) return;
var link = tds[col.order].querySelector('a');
var idText = txt(link || tds[col.order]);
var id = idText.replace(/^order_/, '').trim();
var href = link? link.getAttribute('href') || '': '';
var hm = href.match(/\/orders\/([^\/\?]+)/);
if (hm) id = hm[1];
if (!id) return;
var orderId = 'order_' + id;
var o = store.orders[orderId] || { id: orderId};
o.buyer = col.buyer!== undefined? txt(tds[col.buyer]): (o.buyer || '');
o.date = col.date!== undefined? txt(tds[col.date]): (o.date || '');
o.status = col.status!== undefined? txt(tds[col.status]): (o.status || '');
o.amount = col.amount!== undefined? parseAmount(txt(tds[col.amount])): (o.amount || 0);
if (col.items!== undefined) {
var qm = txt(tds[col.items]).match(/合計数量：\s*(\d+)/);
o.qty = qm? parseInt(qm[1], 10): 1;
} else if (!o.qty) { o.qty = 1;}
o.shipping = col.shipping!== undefined? txt(tds[col.shipping]): (o.shipping || '');
o.method = col.method!== undefined? txt(tds[col.method]): (o.method || '');
if (col.dest!== undefined) {
var d = txt(tds[col.dest]);
if (d && d!== '-') o.dest = d;
}
o.updatedAt = new Date().toISOString().slice(0, 10);
store.orders[orderId] = o;
n++;
});
saveStore(store);
return n;
}

// ---- fetch destinations without opening the shipping tab ----
// お届け先タブのページを隠れたiframeで裏読みし、注文番号で照合して住所を入れる。
// iframeの中でもこのスクリプトが動くので、入れ子にならないよう init() 側で止める。
var destState = { running: false, finished: false, done: 0, todo: 0, failed: 0 };
function destProgress() {
var list = waitingOrders();
var total = list.length;
var got = list.filter(function (o) { return !!o.dest;}).length;
return { got: got, total: total, pct: total? Math.round(got / total * 100): 100 };
}
function extractAddr(t) {
if (!t) return '';
t = String(t).replace(/\s+/g, ' ');
var m = t.match(/〒\s*(\d{3}-\d{4})\s+(.{4,90})/);
if (m) {
var rest = m[2].split(/電話番号|電話/)[0].replace(/\s*\d{10,11}\s*$/, '').trim();
if (/(都|道|府|県)/.test(rest)) return '〒' + m[1] + ' ' + rest;
}
var m2 = t.match(/((?:北海道|東京都|京都府|大阪府|[^\s]{2,3}県)[^\s]{2,50}?(?:市|区|町|村)[^\s]{0,40})/);
if (m2) return m2[1].trim();
return '';
}

function destFromDoc(doc) {
if (!doc) return '';
var els = doc.querySelectorAll('div,section,td,dd,dt,li,p,span,h2,h3');
for (var i = 0; i < els.length; i++) {
if (els[i].children.length === 0 && txt(els[i]) === '配送先住所') {
var c = els[i].parentElement;
for (var up = 0; up < 3 && c; up++) {
var a = extractAddr(txt(c));
if (a) return a;
c = c.parentElement;
}
}
}
return '';
}

// メルカリShopsは X-Frame-Options: DENY を返すため、iframeでは読み込めない（以前の0%のまま止まる原因）。
// fetchでHTMLを取り、DOMとして読む＋埋め込みデータの文字列から「配送先住所」の後ろを読む。
async function fetchPage(url) {
var res = await fetch(url, { credentials: 'same-origin' });
if (!res.ok) throw new Error('HTTP ' + res.status);
var html = await res.text();
var doc = null;
try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch (e) {}
return { html: html, doc: doc };
}

// 埋め込みデータ（エスケープ文字・タグ・JSON記号）をふつうの文字列に近づける
function plainText(html) {
return String(html || '')
.replace(/\\u([0-9a-fA-F]{4})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
.replace(/\\"/g, '"')
.replace(/<[^>]*>/g, ' ')
.replace(/"[A-Za-z_$][\w$]*"\s*:/g, ' ')
.replace(/"\$[^"]*"\s*,\s*"[^"]*"\s*,\s*(?:null|"[^"]*")\s*,/g, ' ')
.replace(/[{}\[\]",]/g, ' ')
.replace(/\bnull\b/g, ' ')
.replace(/\$L?\w*/g, ' ')
.replace(/\s+/g, ' ');
}

function destFromHtml(html) {
var t = plainText(html);
var idx = t.indexOf('配送先住所');
while (idx >= 0) {
var a = extractAddr(t.slice(idx + 5, idx + 400));
if (a) return a;
idx = t.indexOf('配送先住所', idx + 5);
}
return '';
}

async function fetchDestinations(force) {
if (destState.running) return;
if (destState.finished && !force) return;
destState.finished = false;
destState.running = true;
destState.failed = 0;
render();
try {
// 第1段階: お届け先タブの一覧を裏で読んで一括取得（サーバーが表を返す場合だけ効く）
var params = new URLSearchParams(location.search);
params.set('displayMode', 'shipping');
if (!params.get('shopId')) params.set('shopId', shopIdFromUrl());
var listUrl = location.origin + location.pathname + '?' + params.toString();
try {
var p1 = await fetchPage(listUrl);
if (p1.doc) parseTable(p1.doc);
} catch (e) {}
render();
// 第2段階: 残りは注文詳細ページを1件ずつ読んで「配送先住所」を読む
var shopId = shopIdFromUrl();
var targets = waitingOrders().filter(function (o) { return !o.dest; });
for (var i = 0; i < targets.length; i++) {
var o = targets[i];
var dest = '';
try {
var p2 = await fetchPage('/seller/shops/' + shopId + '/orders/' + o.id.replace(/^order_/, ''));
dest = (p2.doc && destFromDoc(p2.doc)) || destFromHtml(p2.html);
} catch (e) {}
if (dest) { o.dest = dest; store.orders[o.id] = o; saveStore(store); }
else destState.failed++;
destState.done = i + 1;
destState.todo = targets.length;
render();
await sleep(200);
}
} catch (e) {}
destState.running = false;
destState.finished = true;
render();
}

// ---- summary ----
function waitingOrders() {
return Object.keys(store.orders).map(function (k) { return store.orders[k];})
.filter(function (o) {
// この一覧は発送待ちフィルターで開く想定。発送済みは除外する。
return o.shipping!== '発送済み' && o.status!== '発送済み';
});
}

var GROUP_COLORS = ['#ffccbc', '#90caf9', '#a5d6a7', '#ce93d8', '#fff59d', '#80cbc4', '#ef9a9a', '#9fa8da', '#c5e1a5', '#81d4fa'];
function groupColor(g, idx) {
return GROUP_COLORS[(idx || 0) % GROUP_COLORS.length];
}

function groupByBuyer(list) {
var groups = {};
list.forEach(function (o) {
var key = (o.buyer || '不明') + '｜' + (o.dest || '');
if (!groups[key]) groups[key] = { buyer: o.buyer || '不明', dest: o.dest || '', orders: 0, qty: 0, amount: 0, methods: {}, items: []};
var g = groups[key];
g.orders++; g.qty += o.qty || 1; g.amount += o.amount || 0;
if (o.method) g.methods[o.method] = true;
g.items.push(o);
});
return Object.keys(groups).map(function (k) { return groups[k];})
.sort(function (a, b) { return b.amount - a.amount;});
}

function summaryText(list) {
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1);}, 0);
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0);}, 0);
var lines = ['' + list.length + '件・' + totalQty + '個・' + yen(totalAmt)];
groups.forEach(function (g) {
lines.push('・' + g.buyer + (g.dest? '（' + g.dest + '）': '') + '：' + g.orders + '件・' + g.qty + '個・' + yen(g.amount) + '　配送方法：' + Object.keys(g.methods).join('、'));
g.items.forEach(function (o) {
lines.push('　　- ' + o.date + ' ' + o.id + ' ' + (o.products? o.products.join(' / '): '商品名未取得') + ' ×' + (o.qty || 1) + ' ' + yen(o.amount) + ' ' + (o.shipping || '') + ' ' + (o.method || ''));
});
});
return lines.join('\n');
}

// ---- panel ----
function render() {
var old = document.getElementById(PANEL_ID);
if (old) old.remove();
var table = document.querySelector('table');
if (!table) return;
var list = waitingOrders();
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1);}, 0);
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0);}, 0);
var inProgress = list.filter(function (o) { return o.shipping === '配送手続き中';});

var panel = document.createElement('div');
panel.id = PANEL_ID;
panel.style.cssText = 'border:2px solid #e60012;background:#fff;padding:14px 16px;margin:12px 0;border-radius:8px;font-size:14px;line-height:1.6;color:#222;';
var html = '<div style="font-size:17px;font-weight:bold;">📦 発送待ちまとめ：' + list.length + '件・' + totalQty + '個・' + yen(totalAmt) + ' <span style="font-size:12px;color:#888;font-weight:normal;">v' + SCRIPT_VERSION + '</span></div>';
html += '<div style="color:#666;font-size:12px;">このページの表から読み取った内容です。支払い待ちは含みません。商品名は一覧にないため、必要なときは「商品名を取得」を押してください。</div>';
var dp = destProgress();
if (list.length && dp.got < dp.total && destState.running) {
var stepPct = destState.todo ? Math.round(destState.done / destState.todo * 100) : 0;
html += '<div style="margin-top:8px;">お届け先を取得中… <b>' + stepPct + '%</b>（確認 ' + (destState.done || 0) + '/' + (destState.todo || '?') + '件・取得済み ' + dp.got + '/' + dp.total + '件）'
+ '<div style="background:#eee;border-radius:4px;height:10px;margin-top:4px;"><div style="background:#e60012;height:10px;border-radius:4px;width:' + stepPct + '%;"></div></div></div>';
} else if (list.length && dp.got < dp.total && destState.finished) {
html += '<div style="margin-top:8px;color:#b26a00;">お届け先を取得できなかった注文が ' + (dp.total - dp.got) + '件あります（取得済み ' + dp.got + '/' + dp.total + '件）。「お届け先を再取得」で再試行できます。</div>';
} else if (list.length && destState.finished) {
html += '<div style="margin-top:8px;color:#2a7d2a;">お届け先の取得が完了しました（100%）</div>';
}
if (inProgress.length) {
html += '<div style="background:#fff3cd;padding:6px 8px;border-radius:4px;margin-top:8px;">⚠️ 配送手続き中の注文が ' + inProgress.length + '件あります（' + inProgress.map(function (o) { return o.id;}).join('、') + '）。二重発送に注意してください。</div>';
}
if (!list.length) {
html += '<div style="margin-top:8px;">発送待ちの注文が読み取れていません。発送待ちフィルターで一覧を開いてください。</div>';
} else {
html += '<table style="width:100%;border-collapse:collapse;margin-top:10px;font-size:14px;"><thead><tr>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">購入者</th>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">お届け先</th>'
+ '<th style="text-align:right;border-bottom:1px solid #ccc;padding:4px;">件数</th>'
+ '<th style="text-align:right;border-bottom:1px solid #ccc;padding:4px;">個数</th>'
+ '<th style="text-align:right;border-bottom:1px solid #ccc;padding:4px;">金額</th>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">配送方法</th></tr></thead><tbody>';
groups.forEach(function (g, gi) {
html += '<tr style="background:' + groupColor(g, gi) + ';"><td style="padding:4px;border-bottom:1px solid #eee;">' + escapeHtml(g.buyer) + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;">' + escapeHtml(g.dest || (destState.running? 'お届け先を取得中…': 'お届け先 未取得')) + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;text-align:right;">' + g.orders + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;text-align:right;">' + g.qty + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;text-align:right;">' + yen(g.amount) + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;">' + escapeHtml(Object.keys(g.methods).join('、')) + '</td></tr>';
});
html += '</tbody></table>';
html += '<details style="margin-top:8px;"><summary>注文ごとの明細を見る</summary><pre style="white-space:pre-wrap;font-size:12px;">' + escapeHtml(summaryText(list)) + '</pre></details>';
}
html += '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">'
+ '<button type="button" data-ms="fullscreen" style="padding:6px 10px;cursor:pointer;font-weight:bold;">全画面で見る</button>'
+ (destState.finished && dp.got < dp.total? '<button type="button" data-ms="dest" style="padding:6px 10px;cursor:pointer;">お届け先を再取得</button>': '')
+ '<button type="button" data-ms="pages" style="padding:6px 10px;cursor:pointer;">全ページ読み込む</button>'
+ '<button type="button" data-ms="products" style="padding:6px 10px;cursor:pointer;">商品名を取得</button>'
+ '<button type="button" data-ms="copy" style="padding:6px 10px;cursor:pointer;">まとめをコピー</button>'
+ '<button type="button" data-ms="clear" style="padding:6px 10px;cursor:pointer;">保存データを消す</button>'
+ '<span data-ms="msg" style="align-self:center;color:#666;"></span></div>'
+ '<div style="margin-top:6px;color:#888;font-size:12px;">スクリプト v' + SCRIPT_VERSION + '　更新元：GitHub taka5318/mercari-shops-scripts</div>';
panel.innerHTML = html;
table.parentElement.insertBefore(panel, table);

panel.querySelector('[data-ms="fullscreen"]').addEventListener('click', openFullscreen);
var destBtn = panel.querySelector('[data-ms="dest"]');
if (destBtn) destBtn.addEventListener('click', function () { fetchDestinations(true); });
panel.querySelector('[data-ms="pages"]').addEventListener('click', loadAllPages);
panel.querySelector('[data-ms="products"]').addEventListener('click', fetchProductNames);
panel.querySelector('[data-ms="copy"]').addEventListener('click', function () {
var t = summaryText(waitingOrders());
if (navigator.clipboard && navigator.clipboard.writeText) {
navigator.clipboard.writeText(t).then(function () { setMsg('コピーしました');});
} else { setMsg('コピーできませんでした');}
});
panel.querySelector('[data-ms="clear"]').addEventListener('click', function () {
if (confirm('保存した注文データを消しますか？')) {
store = { orders: {}}; saveStore(store); render();
}
});
}
function escapeHtml(s) {
return String(s == null? '': s).replace(/[&<>"']/g, function (c) {
return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
});
}
function setMsg(m) {
var el = document.querySelector('#' + PANEL_ID + ' [data-ms="msg"]');
if (el) el.textContent = m;
}

// ---- full-screen list: buyer / destination / qty / delivery method ----
function openFullscreen() {
var old = document.getElementById('ms-shipping-fullscreen');
if (old) old.remove();
var list = waitingOrders();
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1); }, 0); 
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0); }, 0);
var overlay = document.createElement('div');
overlay.id = 'ms-shipping-fullscreen';
overlay.style.cssText = 'position:fixed;inset:0;z-index:999999;background:#fff;overflow:auto;padding:24px 32px;font-size:16px;line-height:1.7;color:#222;';
var html = '<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">'
+ '<div><div style="font-size:24px;font-weight:bold;">📦 発送待ち一覧（全画面） <span style="font-size:14px;color:#888;">v' + SCRIPT_VERSION + '</span></div>'
+ '<div style="color:#666;">' + list.length + '件・' + totalQty + '個・' + yen(totalAmt) + '　' + new Date().toLocaleString('ja-JP') + '時点の読み取り</div></div>'
+ '<button type="button" data-ms="close-full" style="padding:10px 18px;cursor:pointer;font-size:16px;">✕ 閉じる</button></div>';
html += '<table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:16px;"><thead><tr>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">購入者</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">配送先</th>'
+ '<th style="text-align:right;border-bottom:2px solid #222;padding:8px;">件数</th>'
+ '<th style="text-align:right;border-bottom:2px solid #222;padding:8px;">個数</th>'
+ '<th style="text-align:right;border-bottom:2px solid #222;padding:8px;">金額</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">配送方法</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">発送手続き</th></tr></thead><tbody>';
groups.forEach(function (g, gi) {
html += '<tr style="background:' + groupColor(g, gi) + ';"><td style="padding:10px 8px;border-bottom:1px solid #ddd;font-weight:bold;">' + escapeHtml(g.buyer) + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;">' + escapeHtml(g.dest || 'お届け先 未取得') + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;text-align:right;">' + g.orders + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;text-align:right;">' + g.qty + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;text-align:right;">' + yen(g.amount) + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;">' + escapeHtml(Object.keys(g.methods).join('、')) + '</td><td style="border-bottom:1px solid #ddd;"></td></tr>';
g.items.forEach(function (o) {
html += '<tr><td style="padding:6px 8px 6px 24px;border-bottom:1px solid #eee;color:#555;font-size:14px;" colspan="2">' + escapeHtml(o.date + '　' + o.id + '　' + (o.products ? o.products.join(' / ') : '')) + '</td>'
+ '<td style="padding:6px 8px;border-bottom:1px solid #eee;color:#555;font-size:14px;text-align:right;">1</td>'
+ '<td style="padding:6px 8px;border-bottom:1px solid #eee;color:#555;font-size:14px;text-align:right;">' + (o.qty || 1) + '</td>'
+ '<td style="padding:6px 8px;border-bottom:1px solid #eee;color:#555;font-size:14px;text-align:right;">' + yen(o.amount) + '</td>'
+ '<td style="padding:6px 8px;border-bottom:1px solid #eee;color:#555;font-size:14px;">' + escapeHtml((o.method || '') + ' ' + (o.shipping || '')) + '</td>'
+ '<td style="padding:6px 8px;border-bottom:1px solid #eee;">' + shipButtons(o) + '</td></tr>';
});
});
html += '</tbody></table>';
html += '<div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap;">'
+ '<button type="button" data-ms="copy-full" style="padding:10px 16px;cursor:pointer;">まとめをコピー</button>'
+ '<button type="button" data-ms="print-full" style="padding:10px 16px;cursor:pointer;">🖨 A4で印刷</button>'
+ '<button type="button" data-ms="close-full2" style="padding:10px 16px;cursor:pointer;">閉じる（Escでも閉じます）</button></div>';
overlay.innerHTML = html;
document.body.appendChild(overlay);
function close() { overlay.remove(); document.removeEventListener('keydown', onKey); }
function onKey(e) { if (e.key === 'Escape') close(); }
document.addEventListener('keydown', onKey);
overlay.querySelector('[data-ms="close-full"]').addEventListener('click', close);
overlay.querySelector('[data-ms="close-full2"]').addEventListener('click', close);
overlay.querySelector('[data-ms="copy-full"]').addEventListener('click', function () {
var t = summaryText(waitingOrders());
if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t);
});
overlay.querySelector('[data-ms="print-full"]').addEventListener('click', function () { printList(waitingOrders()); });
overlay.querySelectorAll('[data-ship]').forEach(function (b) {
b.addEventListener('click', function () {
try { sessionStorage.setItem(SHIP_KEY, JSON.stringify({ orderId: b.getAttribute('data-order'), method: b.getAttribute('data-ship') })); } catch (e) {}
location.href = '/seller/shops/' + shopIdFromUrl() + '/orders/' + b.getAttribute('data-order');
});
});
}

function shipButtons(o) {
if ((o.method || '').indexOf('らくらくメルカリ便') === -1) return '';
var oid = (o.id || '').replace(/^order_/, '');
var bs = 'type="button" data-order="' + oid + '" style="padding:4px 8px;cursor:pointer;font-size:13px;margin-right:4px;"';
return '<button ' + bs + ' data-ship="seven">セブンで発送</button>'
+ '<button ' + bs + ' data-ship="office">ヤマト営業所</button>'
+ '<button ' + bs + ' data-ship="pickup">集荷を依頼</button>';
}

// ---- A4印刷（インク節約: 白黒のみ。グループがページをまたぐと名前・住所が次ページの先頭にも繰り返される） ----
function injectPrintStyle() {
if (document.getElementById('mss-print-style')) return;
var st = document.createElement('style');
st.id = 'mss-print-style';
st.textContent = '#mss-print-root{display:none}'
+ '@media print{'
+ 'body>*:not(#mss-print-root){display:none!important}'
+ '#mss-print-root{display:block!important;font-family:sans-serif;color:#000;font-size:12pt}'
+ '#mss-print-root h1{font-size:15pt;margin:0 0 4pt}'
+ '#mss-print-root .sub{font-size:10.5pt;margin-bottom:10pt}'
+ '#mss-print-root table{border-collapse:collapse;width:100%;margin-bottom:14pt}'
+ '#mss-print-root thead{display:table-header-group}'
+ '#mss-print-root tr{page-break-inside:avoid}'
+ '#mss-print-root th,#mss-print-root td{border:1px solid #666;padding:4pt 6pt;text-align:left;font-weight:normal;vertical-align:top}'
+ '#mss-print-root .gh th{font-weight:bold;font-size:12.5pt;border-bottom:2.5px solid #000;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
+ '#mss-print-root .ch th{font-weight:bold}'
+ '#mss-print-root .ck{width:22pt;text-align:center}'
+ '#mss-print-root .num{text-align:right;white-space:nowrap}'
+ '@page{size:A4;margin:12mm}'
+ '}';
document.head.appendChild(st);
}

function buildPrintHtml(list) {
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1); }, 0);
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0); }, 0);
var now = new Date();
var dateStr = now.getFullYear() + '/' + (now.getMonth() + 1) + '/' + now.getDate() + ' ' + ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
var html = '<h1>発送待ちリスト</h1><div class="sub">' + dateStr + '　' + list.length + '件・' + totalQty + '個・' + yen(totalAmt) + '　※1注文=1梱包。封の前に商品名・サイズ・個数を声に出して確認</div>';
var PRINT_COLORS = ['#fff0e6', '#e3f0fd', '#e6f4e7', '#f5e8f7', '#fffde0', '#e0f2f1', '#fde8e8', '#e8eaf6', '#f1f8e3', '#e1f5fe'];
groups.forEach(function (g, gi) {
html += '<table><thead>'
+ '<tr class="gh"><th colspan="5" style="background-color:' + PRINT_COLORS[gi % PRINT_COLORS.length] + ';">' + escapeHtml(g.buyer) + (g.dest ? '　' + escapeHtml(g.dest) : '　（お届け先 未取得）') + '　／　' + g.orders + '件・' + g.qty + '個・' + yen(g.amount) + '</th></tr>'
+ '<tr class="ch"><th class="ck">✓</th><th>商品</th><th class="num">数量</th><th class="num">金額</th><th>配送方法</th></tr>'
+ '</thead><tbody>';
g.items.forEach(function (o) {
var name = (o.products && o.products.length) ? o.products.join(' / ') : (o.product || '');
html += '<tr><td class="ck">□</td><td>' + escapeHtml(name) + '</td><td class="num">' + (o.qty || 1) + '</td><td class="num">' + yen(o.amount || 0) + '</td><td>' + escapeHtml(o.method || '') + '</td></tr>';
});
html += '</tbody></table>';
});
return html;
}

function printList(list) {
injectPrintStyle();
var root = document.getElementById('mss-print-root');
if (!root) {
root = document.createElement('div');
root.id = 'mss-print-root';
document.body.appendChild(root);
}
root.innerHTML = buildPrintHtml(list);
window.print();
}

// ---- 発送手続きショートカット（らくらくメルカリ便のみ） ----
// 全画面でボタンを押すと注文詳細へ移動し、「配送手続きをする」→目的の発送方法ボタンを自動で押す。最後の確定は押さない。
var SHIP_KEY = 'mss-ship-action';
var SHIP_METHODS = { seven: 'セブン-イレブンで発送', office: 'ヤマトの営業所で発送', pickup: '集荷サービスを依頼する' };
function findClickableByText(text) {
var els = document.querySelectorAll('button, a, [role="button"]');
for (var i = 0; i < els.length; i++) {
if (txt(els[i]) === text && !els[i].disabled) return els[i];
}
return null;
}
async function runShipAutomation() {
if (window.top !== window.self) return false;
var raw = null;
try { raw = sessionStorage.getItem(SHIP_KEY); } catch (e) {}
if (!raw) return false;
var act = null;
try { act = JSON.parse(raw); } catch (e) {}
if (!act || !act.orderId || !SHIP_METHODS[act.method]) { try { sessionStorage.removeItem(SHIP_KEY); } catch (e) {} return false; }
if (location.pathname.indexOf('/orders/' + act.orderId) === -1) return false;
var target = SHIP_METHODS[act.method];
if (location.pathname.indexOf('/shippings/') !== -1) {
for (var i = 0; i < 40; i++) {
var btn = findClickableByText(target);
if (btn) {
try { sessionStorage.removeItem(SHIP_KEY); } catch (e) {}
btn.click();
return true;
}
await sleep(500);
}
try { sessionStorage.removeItem(SHIP_KEY); } catch (e) {}
return true;
}
for (var j = 0; j < 40; j++) {
var startBtn = findClickableByText('選択した商品の配送手続きをする');
if (startBtn) { startBtn.click(); return true; }
var link = document.querySelector('a[href*="/shippings/"]');
if (link) { location.href = link.href; return true; }
await sleep(500);
}
try { sessionStorage.removeItem(SHIP_KEY); } catch (e) {}
return true;
}

// ---- load all pages (Next page button) ----
async function loadAllPages() {
setMsg('全ページ読み込み中…');
var seen = new Set();
for (var i = 0; i < 10; i++) {
parseTable();
var next = document.querySelector('button[aria-label="Next page"]');
if (!next || next.disabled) break;
var firstBefore = txt(document.querySelector('table tbody tr'));
next.click();
// 表が更新されるまで待つ
for (var w = 0; w < 20; w++) {
await sleep(300);
var firstNow = txt(document.querySelector('table tbody tr'));
if (firstNow && firstNow!== firstBefore) break;
}
var key = txt(document.querySelector('table tbody tr'));
if (seen.has(key)) break;
seen.add(key);
}
parseTable();
// 最初のページに戻す
for (var j = 0; j < 10; j++) {
var prev = document.querySelector('button[aria-label="Previous page"]');
if (!prev || prev.disabled) break;
prev.click();
await sleep(500);
}
render();
setMsg('全ページ読み込みました');
}

// ---- fetch product names from order detail pages (best effort) ----
async function fetchProductNames() {
setMsg('商品名を取得中…');
var shopId = shopIdFromUrl();
var list = waitingOrders();
for (var i = 0; i < list.length; i++) {
var o = list[i];
if (o.products && o.products.length) continue;
try {
var res = await fetch('/seller/shops/' + shopId + '/orders/' + o.id.replace(/^order_/, ''), { credentials: 'same-origin'});
var text = await res.text();
var found = [];
// 詳細ページの商品行のパターン（例：Mellojoy … ￥4,780 送料込み 数量:1）
var re = /([^"\\<>]{2,120}?)\s*￥[\d,]+\s*送料込み\s*数量:\s*(\d+)/g;
var m;
while ((m = re.exec(text))!== null) {
var name = m[1].replace(/\\u0026/g, '&').replace(/\\"/g, '"').trim();
if (name && found.indexOf(name) < 0) found.push(name);
}
if (found.length) { o.products = found; store.orders[o.id] = o; saveStore(store);}
} catch (e) {}
setMsg('商品名を取得中… ' + Math.round((i + 1) / list.length * 100) + '%（' + (i + 1) + '/' + list.length + '）');
await sleep(200);
}
render();
setMsg('商品名の取得が終わりました（取れなかった注文は一覧のままです）');
}

// ---- run ----
function init() {
// 隠れたiframeの中で動いたときは、表を読むだけでパネルは出さない（入れ子防止）
if (window.top !== window.self) {
var tries0 = 0;
var timer0 = setInterval(function () {
tries0++;
if (document.querySelector('table tbody tr')) { clearInterval(timer0); parseTable(); }
else if (tries0 > 40) { clearInterval(timer0); }
}, 500);
return;
}
try { runShipAutomation(); } catch (e) {}
initPanel();
}
function initPanel() {
var tries = 0;
var timer = setInterval(function () {
tries++;
if (document.querySelector('table tbody tr')) {
clearInterval(timer);
parseTable();
render();
fetchDestinations();
// フィルター切替・ページ送りで表が変わったら再集計する
var obs = new MutationObserver(function () {
parseTable();
render();
});
var table = document.querySelector('table');
if (table) obs.observe(table, { childList: true, subtree: true});
} else if (tries > 120) {
clearInterval(timer);
}
}, 500);
}
init();
})();
