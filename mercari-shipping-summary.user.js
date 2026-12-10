// ==UserScript==
// @name Mercari Shops 発送待ちまとめ
// @namespace https://mercari-shops.com/
// @version 1.7.0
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
var SCRIPT_VERSION = '1.7.0';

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
var destState = { running: false, finished: false, attempts: 0 };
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

function loadIframe(url) {
return new Promise(function (resolve) {
var iframe = document.createElement('iframe');
iframe.style.cssText = 'display:none;width:0;height:0;border:0;';
iframe.src = url;
document.body.appendChild(iframe);
var done = false;
function finish() {
if (done) return; done = true;
resolve(iframe);
}
iframe.addEventListener('load', function () { setTimeout(finish, 500); });
setTimeout(finish, 12000);
});
}

async function fetchDestinations(force) {
if (destState.running) return;
if (destState.finished && !force) return;
destState.finished = false;
destState.running = true;
render();
try {
// 第1段階: お届け先タブの一覧を裏で読んで一括取得
var params = new URLSearchParams(location.search);
params.set('displayMode', 'shipping');
if (!params.get('shopId')) params.set('shopId', shopIdFromUrl());
var listUrl = location.origin + location.pathname + '?' + params.toString();
for (var a = 0; a < 2; a++) {
var p0 = destProgress();
if (p0.total && p0.got >= p0.total) break;
var f1 = await loadIframe(listUrl);
await sleep(2500);
try { if (f1.contentDocument) parseTable(f1.contentDocument); } catch (e) {}
try { f1.remove(); } catch (e) {}
render();
}
// 第2段階: 残りは注文詳細ページを1件ずつ開いて「配送先住所」を読む
var shopId = shopIdFromUrl();
var targets = waitingOrders().filter(function (o) { return !o.dest; });
for (var i = 0; i < targets.length; i++) {
var o = targets[i];
var f2 = await loadIframe('/seller/shops/' + shopId + '/orders/' + o.id.replace(/^order_/, ''));
var dest = '';
for (var w = 0; w < 12 && !dest; w++) {
try { dest = destFromDoc(f2.contentDocument); } catch (e) {}
if (!dest) await sleep(500);
}
try { f2.remove(); } catch (e) {}
if (dest) { o.dest = dest; store.orders[o.id] = o; saveStore(store); }
render();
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
if (list.length && dp.got < dp.total) {
html += '<div style="margin-top:8px;">お届け先を取得中… <b>' + dp.pct + '%</b>（' + dp.got + '/' + dp.total + '件）'
+ '<div style="background:#eee;border-radius:4px;height:10px;margin-top:4px;"><div style="background:#e60012;height:10px;border-radius:4px;width:' + dp.pct + '%;"></div></div></div>';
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
+ '<td style="padding:4px;border-bottom:1px solid #eee;">' + escapeHtml(g.dest || (destState.finished? 'お届け先 未取得': 'お届け先を取得中… ' + dp.pct + '%')) + '</td>'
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
function setPrintStyle(css) {
var st = document.getElementById('mss-print-style');
if (!st) {
st = document.createElement('style');
st.id = 'mss-print-style';
document.head.appendChild(st);
}
st.textContent = css;
}
function injectPrintStyle() {
setPrintStyle('#mss-print-root{display:none}'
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
+ '}');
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

// ---- fetch product names from order detail pages ----
// 詳細ページを裏で開いて表示済みの画面から商品名を読む（HTMLの生テキストでは取れないため）
function productsFromDoc(doc) {
if (!doc || !doc.body) return [];
var text = doc.body.innerText || '';
var lines = text.split('\n').map(function (s) { return s.trim(); }).filter(function (s) { return s; });
var found = [];
for (var i = 0; i < lines.length; i++) {
if (/数量\s*[:：]\s*\d+/.test(lines[i])) {
for (var j = i - 1; j >= Math.max(0, i - 5); j--) {
var L = lines[j];
if (/￥[\d,]+/.test(L) || L === '送料込み' || /^数量/.test(L) || L === '取引情報') continue;
if (L.length >= 4 && found.indexOf(L) < 0) { found.push(L); break; }
}
}
}
return found;
}
async function fetchProductNames() {
setMsg('商品名を取得中…');
var shopId = shopIdFromUrl();
var list = waitingOrders();
for (var i = 0; i < list.length; i++) {
var o = list[i];
if (!o.products || !o.products.length) {
try {
var f = await loadIframe('/seller/shops/' + shopId + '/orders/' + o.id.replace(/^order_/, ''));
var found = [];
for (var w = 0; w < 12 && !found.length; w++) {
try { found = productsFromDoc(f.contentDocument); } catch (e) {}
if (!found.length) await sleep(500);
}
try { f.remove(); } catch (e) {}
if (found.length) { o.products = found; store.orders[o.id] = o; saveStore(store); }
} catch (e) {}
}
setMsg('商品名を取得中… ' + Math.round((i + 1) / list.length * 100) + '%（' + (i + 1) + '/' + list.length + '）');
}
render();
setMsg('商品名の取得が終わりました（取れなかった注文は一覧のままです）');
}

// ---- 配送用バーコードを40面ラベルの指定位置に印刷 ----
// 既定はA4 40面（4列×10段、48.3×25.4mm）。シートが違う場合は位置選択画面で列・段・寸法・余白を変更できる。
var LABEL_KEY = 'mss-label-settings';
function labelSettings() {
var s = {};
try { s = JSON.parse(localStorage.getItem(LABEL_KEY)) || {}; } catch (e) {}
if (!s.cols) s = { cols: 4, rows: 10, w: 48.3, h: 25.4, left: 8.4, top: 21.5, offX: 0, offY: 0, pos: 0, topMark: true };
return s;
}
function saveLabelSettings(s) { try { localStorage.setItem(LABEL_KEY, JSON.stringify(s)); } catch (e) {} }

function captureBarcode() {
var els = document.querySelectorAll('h1,h2,h3,div,span,p');
var head = null;
for (var i = 0; i < els.length; i++) {
if (els[i].children.length === 0 && txt(els[i]) === '配送用バーコード') { head = els[i]; break; }
}
if (!head) return null;
var media = document.querySelectorAll('img, canvas, svg');
var src = '';
for (var j = 0; j < media.length; j++) {
var m = media[j];
if (!(head.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
var w = m.naturalWidth || m.width || m.getBoundingClientRect().width;
if (w < 80) continue;
if (m.tagName === 'IMG') src = m.currentSrc || m.src;
else if (m.tagName === 'CANVAS') { try { src = m.toDataURL('image/png'); } catch (e) {} }
else if (m.tagName === 'SVG') src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(m));
if (src) break;
}
if (!src) return null;
var bodyText = document.body ? document.body.innerText : '';
var numM = bodyText.match(/\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{3}/);
var ukeM = bodyText.match(/受付番号\s*[:：]\s*(\d+)/);
return { src: src, number: numM ? numM[0] : '', uketsuke: ukeM ? ukeM[1] : '' };
}

function printLabel(barcode, s) {
setPrintStyle('#mss-label-root{display:none}'
+ '@media print{'
+ 'body>*:not(#mss-label-root){display:none!important}'
+ '#mss-label-root{display:block!important;position:relative;width:210mm;height:297mm;color:#000;font-family:sans-serif}'
+ '#mss-label-root .cell{position:absolute;text-align:center;overflow:hidden}'
+ '#mss-label-root img{display:block;margin:0 auto}'
+ '#mss-label-root .num{font-family:monospace;font-weight:bold}'
+ '#mss-label-root .uke{font-size:7pt}'
+ '#mss-label-root .topmark{position:absolute;left:4mm;top:3mm;font-size:9pt}'
+ '@page{size:A4;margin:0}'
+ '}');
var root = document.getElementById('mss-label-root');
if (!root) {
root = document.createElement('div');
root.id = 'mss-label-root';
document.body.appendChild(root);
}
var col = s.pos % s.cols;
var row = Math.floor(s.pos / s.cols);
var x = s.left + col * s.w + (s.offX || 0);
var y = s.top + row * s.h + (s.offY || 0);
var imgW = Math.min(44, s.w - 3);
var html = '';
if (s.topMark) html += '<div class="topmark">▲ 上</div>';
html += '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;padding-top:1.5mm;box-sizing:border-box;">'
+ '<img src="' + barcode.src + '" style="width:' + imgW + 'mm;">'
+ (barcode.number ? '<div class="num" style="font-size:' + (s.w >= 44 ? 8 : 6.5) + 'pt;">' + escapeHtml(barcode.number) + '</div>' : '')
+ (barcode.uketsuke ? '<div class="uke">受付番号 ' + escapeHtml(barcode.uketsuke) + '</div>' : '')
+ '</div>';
root.innerHTML = html;
var img = root.querySelector('img');
function go() { window.print(); }
if (img && !img.complete) { img.onload = go; img.onerror = go; setTimeout(go, 1500); }
else go();
}

function openLabelPicker(barcode) {
var old = document.getElementById('mss-label-picker');
if (old) old.remove();
var s = labelSettings();
var ov = document.createElement('div');
ov.id = 'mss-label-picker';
ov.style.cssText = 'position:fixed;inset:0;z-index:1000000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;';
function numField(label, key, step) {
return '<label style="font-size:12px;">' + label + ' <input type="number" step="' + step + '" data-k="' + key + '" value="' + s[key] + '" style="width:56px;padding:2px;"></label>';
}
function render() {
var grid = '';
for (var r = 0; r < s.rows; r++) {
grid += '<div style="display:flex;gap:3px;margin-bottom:3px;">';
for (var c = 0; c < s.cols; c++) {
var idx = r * s.cols + c;
var sel = idx === s.pos;
grid += '<button type="button" data-pos="' + idx + '" style="flex:1;height:26px;cursor:pointer;border:1px solid #999;border-radius:3px;font-size:11px;background:' + (sel ? '#e53935' : '#fff') + ';color:' + (sel ? '#fff' : '#333') + ';">' + (idx + 1) + '</button>';
}
grid += '</div>';
}
ov.innerHTML = '<div style="background:#fff;border-radius:10px;padding:18px;width:min(480px,94vw);max-height:94vh;overflow:auto;color:#222;font-family:sans-serif;">'
+ '<div style="font-size:17px;font-weight:bold;margin-bottom:6px;">🏷 40面ラベルに印刷</div>'
+ '<div style="font-size:13px;color:#555;margin-bottom:10px;">印刷するマスを選んでください。次回は次のマスが最初から選ばれます。</div>'
+ '<div style="border:2px solid #333;border-radius:4px;padding:8px 8px 4px;margin-bottom:10px;">'
+ '<div style="text-align:center;font-weight:bold;margin-bottom:6px;">▲ シートの上辺（この向きで給紙）</div>'
+ grid
+ '</div>'
+ '<div style="font-size:12.5px;background:#fff8e1;border:1px solid #ffe082;border-radius:6px;padding:8px 10px;margin-bottom:10px;line-height:1.6;">'
+ '用紙の入れ方: シートの上辺（▲側）を先に給紙してください。印刷面が上か下かはプリンターで逆になります。最初は普通紙で試し刷りし、位置と裏表を確認してからラベルシートを入れてください。印刷は「実際のサイズ（100%）」で、余白なし設定にしてください。</div>'
+ '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">'
+ numField('列', 'cols', '1') + numField('段', 'rows', '1')
+ numField('ラベル幅mm', 'w', '0.1') + numField('高さmm', 'h', '0.1')
+ numField('左余白mm', 'left', '0.1') + numField('上余白mm', 'top', '0.1')
+ numField('微調整Xmm', 'offX', '0.5') + numField('微調整Ymm', 'offY', '0.5')
+ '<label style="font-size:12px;"><input type="checkbox" data-k="topMark"' + (s.topMark ? ' checked' : '') + '> 上辺マークを印刷</label>'
+ '</div>'
+ '<div style="display:flex;gap:8px;justify-content:flex-end;">'
+ '<button type="button" data-act="close" style="padding:9px 16px;cursor:pointer;">閉じる</button>'
+ '<button type="button" data-act="print" style="padding:9px 20px;cursor:pointer;background:#e53935;color:#fff;border:none;border-radius:6px;font-weight:bold;">この位置に印刷</button>'
+ '</div></div>';
ov.querySelectorAll('[data-pos]').forEach(function (b) {
b.addEventListener('click', function () { s.pos = parseInt(b.getAttribute('data-pos'), 10); saveLabelSettings(s); render(); });
});
ov.querySelectorAll('input[data-k]').forEach(function (inp) {
inp.addEventListener('change', function () {
var k = inp.getAttribute('data-k');
if (inp.type === 'checkbox') s[k] = inp.checked;
else s[k] = parseFloat(inp.value) || 0;
if (k === 'cols' || k === 'rows') { s.cols = Math.max(1, Math.round(s.cols)); s.rows = Math.max(1, Math.round(s.rows)); if (s.pos >= s.cols * s.rows) s.pos = 0; }
saveLabelSettings(s);
render();
});
});
ov.querySelector('[data-act="close"]').addEventListener('click', function () { ov.remove(); });
ov.querySelector('[data-act="print"]').addEventListener('click', function () {
saveLabelSettings(s);
ov.remove();
printLabel(barcode, s);
s.pos = (s.pos + 1) % (s.cols * s.rows);
saveLabelSettings(s);
});
}
render();
document.body.appendChild(ov);
}

function initLabelPrint() {
if (location.pathname.indexOf('/shippings/') === -1) return;
var tries = 0;
var timer = setInterval(function () {
tries++;
if (tries > 120) { clearInterval(timer); return; }
if (document.getElementById('mss-label-btn')) return;
var bc = captureBarcode();
if (!bc) return;
var btn = document.createElement('button');
btn.id = 'mss-label-btn';
btn.type = 'button';
btn.textContent = '🏷 40面ラベルに印刷';
btn.style.cssText = 'display:block;margin:14px auto;padding:12px 22px;font-size:16px;font-weight:bold;background:#222;color:#fff;border:none;border-radius:8px;cursor:pointer;';
btn.addEventListener('click', function () {
var b2 = captureBarcode();
if (b2) openLabelPicker(b2);
});
var els = document.querySelectorAll('h1,h2,h3,div,span,p');
for (var i = 0; i < els.length; i++) {
if (els[i].children.length === 0 && txt(els[i]) === '配送用バーコード') {
els[i].parentNode.insertBefore(btn, els[i].nextSibling);
break;
}
}
}, 1000);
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
try { initLabelPrint(); } catch (e) {}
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
