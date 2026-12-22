// ==UserScript==
// @name Mercari Shops 発送待ちまとめ
// @namespace https://mercari-shops.com/
// @version 1.10.21
// @updateURL https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-shipping-summary.user.js
// @downloadURL https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-shipping-summary.user.js
// @description メルカリショップスの受注一覧で、発送待ちを購入者別・お届け先別にまとめて表示します。注文一覧の表が持っている注文データから、商品名とお届け先を自動で読み取ります（足りないときはお届け先タブを一時的に開いて補います）。「全画面で見る」ボタンで、購入者・配送先・個数・配送方法の一覧を全画面で見られます。ブラウザ内だけで動き、注文データを外部に送りません。
// @author Muse
// @match https://mercari-shops.com/seller/shops/*/orders*
// @grant none
// @run-at document-idle
// ==/UserScript==

(function () {
'use strict';

var STORE_KEY = 'ms-shipping-summary-v1';
var PANEL_ID = 'ms-shipping-summary-panel';
var SCRIPT_VERSION = '1.10.21';

// 保存した注文は補足表示用。期限を付ける根拠はこの画面で確認した現在の状態だけとし、保存しない。
var storeShop, store, legacyIds, checked, visibleIds, pageMoveAt;
function orderKey(value) {
var id = String(value || '').trim().replace(/^(?:order_)+/, '');
return /^[a-zA-Z0-9_-]+$/.test(id) ? 'order_' + id : '';
}
function readStore(key) {
try {
var data = JSON.parse(localStorage.getItem(key) || '{}');
if (!data || typeof data !== 'object' || Array.isArray(data)) return { orders: {} };
if (!data.orders || typeof data.orders !== 'object' || Array.isArray(data.orders)) data.orders = {};
return data;
} catch (e) { return { orders: {} }; }
}
function selectShop() {
var shop = shopIdFromUrl();
if (storeShop === shop) return;
storeShop = shop;
store = shop ? readStore(STORE_KEY + ':' + shop) : { orders: {} };
checked = new Map();
visibleIds = new Set();
pageMoveAt = 0;
legacyIds = new Set();
// 旧版は全店共通で所属が不明。消去や他店の内容の転記はせず、未確認の件数と設定だけを引き継ぐ。
var legacy = readStore(STORE_KEY);
if (store.deadlineDays == null) store.deadlineDays = legacy.deadlineDays;
Object.keys(legacy.orders).forEach(function (id) {
var o = legacy.orders[id], key = orderKey(id);
if (key && o && !o.closed && statusKind(o.status) !== 'done' && statusKind(o.shipping) !== 'done') legacyIds.add(key);
});
}
function saveStore(s) {
if (!storeShop || shopIdFromUrl() !== storeShop || s !== store) return;
try { localStorage.setItem(STORE_KEY + ':' + storeShop, JSON.stringify(s)); } catch (e) {}
}
selectShop();
// 公式のページ送り操作を観測するだけ。自動のタブ切替でも別ページで確認した注文を失わない。
document.addEventListener('click', function (event) {
var b = event.target && event.target.closest && event.target.closest('button[aria-label]');
if (b && /^(Next|Previous) page$/.test(b.getAttribute('aria-label'))) pageMoveAt = Date.now();
}, true);

// ---- 注文一覧の表が持っている注文データから、商品名・数量・お届け先を読む ----
// 表を描いている画面部品（React）に、サイトが受け取った注文データ（data[i].order）が渡されている。
// 表示中の画面から読むだけなので、起動の順番に左右されず、追加の通信や外部送信もしない。
// （注文詳細ページのHTMLには中身が無く、サイトの通信は起動時に保持されるため横から読めない）
function fmtZip(z) {
z = String(z || '').replace(/[^\d]/g, '');
return z.length === 7 ? z.slice(0, 3) + '-' + z.slice(3) : z;
}
function addrFromNode(node) {
var a = node && (node.primaryShippingAddress || (node.shippingSegments && node.shippingSegments[0]));
var ad = a && a.address;
if (!ad) return '';
var body = ((ad.state && ad.state.name) || '') + (ad.city || '') + (ad.address1 || '') + (ad.address2 ? ' ' + ad.address2 : '');
if (!body) return '';
return (ad.zipCode ? '〒' + fmtZip(ad.zipCode) + ' ' : '') + body;
}
// お届け先の氏名（姓 名）。匿名配送などで無ければ空
function nameFromNode(node) {
var fn = (node.primaryShippingAddress && node.primaryShippingAddress.fullName)
|| (node.shippingSegments && node.shippingSegments[0] && node.shippingSegments[0].fullName);
var nm = fn ? [fn.lastName, fn.firstName].filter(Boolean).join(' ') : '';
if (!nm && node.shipping && node.shipping.shippingAddress) {
var sa = node.shipping.shippingAddress;
nm = [sa.lastName, sa.firstName].filter(Boolean).join(' ');
}
return nm.trim();
}
function productsFromNode(node) {
var qty = {};
(node.shippingSegments || []).forEach(function (seg) {
(seg.orderProducts || []).forEach(function (p) {
var k = (p.name || '') + '|' + ((p.variant && p.variant.name) || '');
qty[k] = (qty[k] || 0) + (p.quantity || 0);
});
});
var items = [];
(node.orderProducts || []).forEach(function (p) {
if (!p || !p.name) return;
var v = p.variant && p.variant.name ? '（' + p.variant.name + '）' : '';
var q = p.quantity || qty[p.name + '|' + ((p.variant && p.variant.name) || '')] || 0;
if (!items.some(function (it) { return it.label === p.name + v; })) items.push({ label: p.name + v, q: q });
});
// 注文全体の個数は明細側で「×個数」と出すので、商品が2種類以上のときだけ商品ごとの個数を付ける
return items.map(function (it) { return it.label + (items.length > 1 && it.q > 1 ? ' ×' + it.q : ''); });
}
function ingestOrderNode(node, o) {
if (!node || !o) return;
var names = productsFromNode(node);
if (names.length) o.products = names;
var dest = addrFromNode(node);
if (dest) { o.dest = dest; o.destHidden = false; }
else if (!o.dest && 'primaryShippingAddress' in node) o.destHidden = true; // らくらくメルカリ便（匿名配送）・支払い待ちなど
if (!o.buyer && node.customerInfo && node.customerInfo.nickname) o.buyer = node.customerInfo.nickname;
var nm = nameFromNode(node);
if (nm) o.name = nm;
if (node.openedAt) o.openedAt = node.openedAt;
var qt = 0;
(node.orderProducts || []).forEach(function (p) { qt += p.quantity || 0; });
if (!qt) (node.shippingSegments || []).forEach(function (seg) {
(seg.orderProducts || []).forEach(function (p) { qt += p.quantity || 0; });
});
if (qt) o.qty = qt;

}
function reactDataOfTable(table) {
if (!table) return null;
var keys = Object.keys(table);
var fk = null;
for (var i = 0; i < keys.length; i++) { if (keys[i].indexOf('__reactFiber$') === 0) { fk = keys[i]; break; } }
var f = fk ? table[fk] : null;
for (var d = 0; f && d < 30; d++, f = f.return) {
var p = f.memoizedProps;
if (p && Array.isArray(p.data) && p.data.length && p.data[0] && p.data[0].order && p.data[0].order.id) return p.data;
}
return null;
}
function ingestFromPage(facts) {
var data = null;
try { data = reactDataOfTable(ordersTable()); } catch (e) {}
(data || []).forEach(function (row) {
var node = row && row.order, key = orderKey(node && node.id);
if (!facts.has(key)) return; // 画面に無い行・旧ページのデータは照合に使わない
var evidence = facts.get(key);
evidence.react.push(node.status);
try { ingestOrderNode(node, store.orders[key]); } catch (e) {}
});
}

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

// 注文一覧の表（このスクリプトのパネル・全画面・印刷用の表は除く）
function ordersTable(doc) {
var tables = (doc || document).querySelectorAll('table');
for (var i = 0; i < tables.length; i++) {
if (!tables[i].closest('#' + PANEL_ID + ', #ms-shipping-fullscreen, #mss-print-root')) return tables[i];
}
return null;
}
function firstRow(cell) {
var t = ordersTable();
return t ? t.querySelector('tbody tr' + (cell ? ' ' + cell : '')) : null;
}

// ---- parse the orders table on the current page ----
function parseTable(doc) {
selectShop();
if (!storeShop) return 0;
doc = doc || document;
var table = ordersTable(doc);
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
else if (t.indexOf('お届け先') >= 0 || t === '住所') col.dest = i;
else if (t === '氏名') col.name = i;
else if (t.indexOf('ステータス') >= 0 || t === '注文状況' || t === '取引状況') col.status = i;
});
if (col.order === undefined) return 0;

var rows = table.querySelectorAll('tbody tr');
var facts = new Map();
var n = 0;
rows.forEach(function (tr) {
var tds = tr.querySelectorAll('td');
if (!tds.length || tds.length <= col.order) return;
if (txt(tr).indexOf('注文はありません') >= 0) return;
var link = tds[col.order].querySelector('a');
var href = link ? link.getAttribute('href') || '' : '';
var shop = href.match(/\/seller\/shops\/([^/]+)\//);
if (shop && shop[1] !== storeShop) return;
var hm = href.match(/\/orders\/([^/?#]+)/);
var orderId = orderKey(hm ? hm[1] : txt(link || tds[col.order]));
if (!orderId) return;
if (!facts.has(orderId)) facts.set(orderId, { dom: [], react: [] });
var status = txt(tds[col.status]), shipping = txt(tds[col.shipping]);
facts.get(orderId).dom.push(status, shipping);
var o = store.orders[orderId] || { id: orderId };
o.buyer = col.buyer!== undefined? txt(tds[col.buyer]): (o.buyer || '');
o.date = col.date!== undefined? txt(tds[col.date]): (o.date || '');
if (col.status !== undefined) o.status = status;
o.amount = col.amount!== undefined? parseAmount(txt(tds[col.amount])): (o.amount || 0);
if (col.items!== undefined) {
var qm = txt(tds[col.items]).match(/合計数量：\s*(\d+)/);
o.qty = qm? parseInt(qm[1], 10): 1;
} else if (!o.qty) { o.qty = 1;}
if (col.shipping !== undefined) o.shipping = shipping;
o.method = col.method!== undefined? txt(tds[col.method]): (o.method || '');
if (col.name!== undefined) {
var nmt = txt(tds[col.name]);
if (nmt && nmt!== '-') o.name = nmt;
}
if (col.dest!== undefined) {
var d = txt(tds[col.dest]);
if (d && d!== '-') { o.dest = d.replace(/〒\s+/, '〒'); o.destHidden = false; }
else if (d === '-' && !o.dest) o.destHidden = true; // メルカリ側で住所が「-」（らくらくメルカリ便の匿名配送・支払い待ちなど）
}
o.updatedAt = new Date().toISOString().slice(0, 10);
store.orders[orderId] = o;
n++;
});
// 商品名・数量・お届け先は表の画面部品が持つ注文データから補う
if (doc === document) ingestFromPage(facts);
var supplemental = col.status === undefined && col.shipping === undefined && (col.dest !== undefined || col.name !== undefined);
var paging = pageMoveAt && Date.now() - pageMoveAt < 15000;
if (!supplemental && !destState.running && !paging) {
visibleIds.forEach(function (id) { if (!facts.has(id)) checked.delete(id); });
}
if (!supplemental && (facts.size || !paging)) {
visibleIds = new Set(facts.keys());
pageMoveAt = 0;
}
facts.forEach(function (info, id) { reconcile(store.orders[id], info, supplemental); });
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
var got = list.filter(function (o) { return !!o.dest || !!o.destHidden;}).length;
return { got: got, total: total, pct: total? Math.round(got / total * 100): 100 };
}
// お届け先の自動取得:
// メルカリShopsは X-Frame-Options: DENY でiframeに入れられず、注文詳細のHTMLにも住所は入っていない
// （画面はブラウザ側で組み立てる）。そこで、この画面の「お届け先」タブを一時的に開いて表を読み、
// 全ページ読み終えたら「基本情報」タブへ戻す。
function findTab(name) {
var els = document.querySelectorAll('[role="tab"], button');
for (var i = 0; i < els.length; i++) { if (txt(els[i]) === name) return els[i]; }
return null;
}
function tableHeaders() {
var t = ordersTable();
if (!t) return '';
return Array.prototype.map.call(t.querySelectorAll('thead th'), function (th) { return txt(th); }).join('|');
}
async function waitFor(fn, ms) {
for (var w = 0; w < ms / 250; w++) {
try { if (fn()) return true; } catch (e) {}
await sleep(250);
}
return false;
}
function isShippingTable() { return /住所/.test(tableHeaders()) && !!firstRow('td'); }
function isBasicTable() { return /購入者/.test(tableHeaders()) && !!firstRow('td'); }

async function fetchDestinations(force) {
if (destState.running) return;
if (destState.finished && !force) return;
var p0 = destProgress();
if (!force && p0.total && p0.got >= p0.total) { destState.finished = true; render(); return; }
destState.finished = false;
destState.running = true;
destState.done = 0;
destState.todo = 0;
render();
var switched = false;
try {
if (!isShippingTable()) {
var tab = findTab('お届け先');
if (!tab) throw new Error('お届け先タブが見つかりません');
tab.click();
switched = true;
if (!(await waitFor(isShippingTable, 15000))) throw new Error('お届け先の表が出ませんでした');
}
// 1ページ目から最後まで読む（最大10ページ）
for (var pg = 0; pg < 10; pg++) {
parseTable();
destState.done = pg + 1;
render();
var next = document.querySelector('button[aria-label="Next page"]');
if (!next || next.disabled) break;
var before = txt(firstRow());
next.click();
var changed = await waitFor(function () {
var now = txt(firstRow());
return now && now !== before;
}, 8000);
if (!changed) break;
}
parseTable();
// 1ページ目に戻す
for (var bk = 0; bk < 10; bk++) {
var prev = document.querySelector('button[aria-label="Previous page"]');
if (!prev || prev.disabled) break;
var beforeBk = txt(firstRow());
prev.click();
if (!(await waitFor(function () { var now = txt(firstRow()); return now && now !== beforeBk; }, 8000))) break;
}
} catch (e) {
destState.error = String(e && e.message || e);
}
if (switched) {
var basic = findTab('基本情報');
if (basic) { basic.click(); await waitFor(isBasicTable, 15000); }
}
attachObserver();
destState.running = false;
destState.finished = true;
render();
}

// ---- summary ----
// 「一部発送済み」を完了と誤認しない。フィルター名、空欄、未知の状態は発送待ちの根拠にしない。
function statusKind(value) {
var t = String(value || '').normalize('NFKC').replace(/\s/g, '');
if (!t || /^[-―ー]+$/.test(t)) return '';
if (/一部発送|一部未発送|発送残|PARTIAL/.test(t)) return 'partial';
if (/^(?:発送待ち|STATUS_WAITING_SHIPPING)$/.test(t)) return 'waiting';
if (/^(?:支払(?:い)?待ち|入金待ち|STATUS_WAITING_PAYMENT)$/.test(t)) return 'payment';
if (/^(?:配送|発送)手続(?:き)?中$/.test(t)) return 'progress';
if (/^(?:発送済み?|発送通知済み?|配送済み?|配達済み?|発送完了|配送完了|配達完了|取引完了|キャンセル(?:済み?|完了)?|STATUS_(?:SHIPPED|COMPLETED|CANCELLED|CANCELED))$/.test(t)) return 'done';
if (/^(?:未発送|未手続き|発送前|配送手続き前|配送手続き待ち|発送手続き前|支払い済み?)$/.test(t)) return 'neutral';
return 'unknown';
}
function reconcile(o, info, supplemental) {
var dom = info.dom.map(statusKind), react = info.react.map(statusKind);
var kinds = new Set(dom.concat(react).filter(Boolean));
if (supplemental && !kinds.size) return;
var state = 'unknown';
if (kinds.has('partial')) state = 'partial';
else if (kinds.has('progress')) state = 'progress';
else if (kinds.has('done')) state = kinds.has('waiting') || kinds.has('payment') ? 'conflict' : 'done';
else if (kinds.has('payment')) state = kinds.has('waiting') ? 'conflict' : 'payment';
else if (kinds.has('waiting') && !kinds.has('unknown')) state = 'waiting';
// 表の発送済みと古い一覧データが食い違っても、後から届いた断片だけで復活させない。
if (kinds.has('done')) o.closed = true;
if (o.closed && state === 'waiting') {
if (dom.indexOf('waiting') >= 0 && react.indexOf('waiting') >= 0) o.closed = false;
else state = 'conflict';
}
if (supplemental && state === 'waiting' && checked.has(o.id) && checked.get(o.id) !== 'waiting') state = 'conflict';
checked.set(o.id, state);
}
function orderState(o) {
if (!o || storeShop !== shopIdFromUrl() || store.orders[o.id] !== o) return 'unknown';
return checked.get(o.id) || (o.closed ? 'done' : 'unknown');
}
function waitingOrders() {
selectShop();
return Object.values(store.orders).filter(function (o) { return orderState(o) === 'waiting'; });
}
// 再集計しても、この画面で開いた確認欄と操作中のフォーカスを維持する（別ショップには引き継がない）。
function readReviewPanel(panel, shop) {
var view = { open: {}, focus: null };
if (!panel || panel.mssReviewShop !== shop) return view;
var active = document.activeElement;
panel.querySelectorAll('details[data-ms-review]').forEach(function (d) {
var key = d.getAttribute('data-ms-review');
view.open[key] = d.open;
if (active && d.contains(active)) view.focus = { key: key, order: active.getAttribute('data-ms-review-order') };
});
return view;
}
function restoreReviewFocus(panel, view) {
if (!view.focus) return;
var summary = panel.querySelector('details[data-ms-review="' + view.focus.key + '"] > summary');
var order = orderKey(view.focus.order);
var link = order ? panel.querySelector('[data-ms-review-order="' + order + '"]') : null;
var target = link || summary || panel.querySelector('[data-ms="fullscreen"]');
if (target) target.focus({ preventScroll: true });
}
function reviewHtml(view) {
var reasons = { unknown: '公式の状態を再確認', partial: '一部発送・残りを確認', progress: '配送手続き中・二重発送注意', conflict: '状態不一致・二重発送注意' };
var urgent = [], review = [], payment = [];
var open = view ? view.open : {};
Object.values(store.orders).forEach(function (o) {
if (!o) return;
var state = orderState(o);
var id = escapeHtml(o.id);
if (state === 'progress' || state === 'conflict') {
var order = orderKey(o.id);
if (storeShop && order === o.id) id = '<a data-ms-review-order="' + id + '" href="/seller/shops/' + escapeHtml(storeShop) + '/orders/' + order.slice(6) + '" target="_blank" rel="noopener noreferrer" style="color:#781923;">' + id + '</a>';
urgent.push(id + '：' + reasons[state]);
} else if (state === 'payment') payment.push(id);
else if (reasons[state]) review.push(id + '：' + reasons[state]);
});
function section(key, title, body, style) {
return '<details data-ms-review="' + key + '"' + (open[key] ? ' open' : '') + ' style="' + style + '"><summary style="cursor:pointer;">' + title + '</summary><div style="padding:4px 0 0;overflow-wrap:anywhere;">' + body + '</div></details>';
}
var html = '';
if (urgent.length) html += section('urgent', '<strong>⚠ 二重発送注意 ' + urgent.length + '件</strong>（対象注文を確認）',
'発送せず、公式の注文詳細で状態を確認してください。<br>' + urgent.join('<br>'),
'background:#fff1f2;border:2px solid #b42337;border-radius:6px;color:#781923;padding:6px 8px;margin-top:8px;');
if (review.length) html += section('review', '要確認 ' + review.length + '件（発送待ち・期限・印刷の集計外）', review.join('<br>'),
'background:#fff3cd;padding:6px 8px;margin-top:8px;');
if (payment.length) html += section('payment', '支払い待ち ' + payment.length + '件（発送対象外）', payment.join('、'), 'margin-top:6px;');
var legacy = 0;
legacyIds.forEach(function (id) { if (!store.orders[id]) legacy++; });
if (legacy) html += section('legacy', '旧版の保存分・ショップ未確認 ' + legacy + '件（集計外）',
'対象の一覧で状態を確認してください。ショップを特定できないため、注文番号は表示しません。', 'color:#805500;font-size:12px;margin-top:6px;');
return html;
}

// ---- 注文からの経過日数と発送期限 ----
// 注文日を0日目として数える（日付が変わると1日進む）。期限は商品の「発送までの日数」の上限日
// （初期値3日＝「2〜3日で発送」。パネルで2日・3日・7日に変えられる）。支払い待ちは期限の対象外。
var DEADLINE_CHOICES = [2, 3, 7];
function deadlineDays() {
var d = parseInt(store.deadlineDays, 10);
return DEADLINE_CHOICES.indexOf(d) >= 0 ? d : 3;
}
function orderTime(o) {
if (o && o.openedAt) return o.openedAt * 1000;
var m = String((o && o.date) || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime() : Infinity;
}
function daysSince(o) {
var t = orderTime(o);
if (!isFinite(t)) return null;
var a = new Date(t); a.setHours(0, 0, 0, 0);
var b = new Date(); b.setHours(0, 0, 0, 0);
return Math.max(0, Math.round((b - a) / 86400000));
}
// level: 0=余裕 1=期限の前日 2=期限当日 3=期限超過
function ageInfo(o) {
if (orderState(o) !== 'waiting') return null;
var days = daysSince(o);
if (days == null) return null;
var dl = deadlineDays();
var unpaid = /支払い待ち/.test((o && o.status) || '');
var level = unpaid ? 0 : days > dl ? 3 : days === dl ? 2 : days === dl - 1 ? 1 : 0;
var mark = unpaid ? '支払い待ち' : level === 3 ? '⛔ 期限超過（' + (days - dl) + '日）' : level === 2 ? '🔴 今日が期限' : level === 1 ? '⚠ 期限まであと1日' : '';
return { days: days, level: level, mark: mark, unpaid: unpaid };
}
var AGE_COLORS = ['#43a047', '#f9a825', '#e53935', '#8e0000'];
var AGE_TEXT = ['#2e7d32', '#9a5b00', '#c62828', '#8e0000'];
var AGE_BG = ['#ffffff', '#fff3c4', '#ffe0e0', '#ffcdd2'];
// 経過の列はグループの色に関係なく白（期限が近いものは薄い黄・赤）にして読みやすくする
function ageCellBg(info) { return 'background:' + (info && !info.unpaid ? AGE_BG[info.level] : '#ffffff') + ';'; }
function ageTextColor(info) { return !info ? '#999' : info.unpaid ? '#757575' : AGE_TEXT[info.level]; }
function ageColor(info) { return !info ? '#999' : info.unpaid ? '#9e9e9e' : AGE_COLORS[info.level]; }
function ageText(info) { return info ? info.days + '日目' + (info.mark ? ' ' + info.mark : '') : '日付不明'; }
// 0日目〜7日目を長さで表すバー（8日目以降は満タン）
function ageBar(info, big) {
if (!info) return '<span style="color:#999;font-size:12px;">日付不明</span>';
var pct = Math.min(info.days + 1, 8) / 8 * 100;
var color = ageColor(info);
var h = big ? 12 : 10;
return '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:' + (big ? 190 : 150) + 'px;">'
+ '<div style="flex:1;min-width:70px;background:rgba(0,0,0,.1);border-radius:4px;height:' + h + 'px;"><div style="width:' + pct + '%;background:' + color + ';height:' + h + 'px;border-radius:4px;"></div></div>'
+ '<span style="white-space:nowrap;font-size:' + (big ? 14 : 12) + 'px;font-weight:bold;color:' + ageTextColor(info) + ';">' + info.days + '日目</span>'
+ (info.mark ? '<span style="white-space:nowrap;font-size:' + (big ? 13 : 12) + 'px;font-weight:bold;color:' + ageTextColor(info) + ';">' + escapeHtml(info.mark) + '</span>' : '')
+ '</div>';
}
// グループ内でいちばん期限が迫っている注文
function groupAge(g) {
var best = null;
g.items.forEach(function (o) {
var a = ageInfo(o);
if (a && (!best || a.level > best.level || (a.level === best.level && a.days > best.days))) best = a;
});
return best;
}
function ageEdge(info) {
return info && info.level >= 1 ? 'border-left:6px solid ' + ageColor(info) + ';' : 'border-left:6px solid transparent;';
}

var GROUP_COLORS = ['#ffccbc', '#90caf9', '#a5d6a7', '#ce93d8', '#fff59d', '#80cbc4', '#ef9a9a', '#9fa8da', '#c5e1a5', '#81d4fa'];
function groupColor(g, idx) {
return GROUP_COLORS[(idx || 0) % GROUP_COLORS.length];
}

function destLabel(g) {
return g.items.every(function (o) { return o.destHidden; }) ? 'お届け先 非表示（匿名配送・支払い待ちなど）' : 'お届け先 未取得';
}

// ニックネームの横にお届け先の氏名
function buyerLabel(g) {
return g.buyer + (g.names && g.names.length ? '（' + g.names.join('・') + '）' : '');
}

function groupByBuyer(list) {
var groups = {};
list.forEach(function (o) {
var key = (o.buyer || '不明') + '｜' + (o.dest || '');
if (!groups[key]) groups[key] = { buyer: o.buyer || '不明', dest: o.dest || '', orders: 0, qty: 0, amount: 0, methods: {}, items: [], names: []};
var g = groups[key];
g.orders++; g.qty += o.qty || 1; g.amount += o.amount || 0;
if (o.method) g.methods[o.method] = true;
g.items.push(o);
if (o.name && g.names.indexOf(o.name) < 0) g.names.push(o.name);
});
// 注文が早い順：グループ内は古い注文から、グループはいちばん古い注文の順
return Object.keys(groups).map(function (k) {
var g = groups[k];
g.items.sort(function (a, b) { return orderTime(a) - orderTime(b); });
g.firstTime = g.items.length ? orderTime(g.items[0]) : Infinity;
return g;
}).sort(function (a, b) { return (a.firstTime - b.firstTime) || (b.amount - a.amount); });
}

function summaryText(list) {
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1);}, 0);
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0);}, 0);
var lines = ['' + list.length + '件・' + totalQty + '個・' + yen(totalAmt)];
groups.forEach(function (g) {
lines.push('・' + buyerLabel(g) + (g.dest? '（' + g.dest + '）': '') + '：' + g.orders + '件・' + g.qty + '個・' + yen(g.amount) + '　配送方法：' + Object.keys(g.methods).join('、'));
g.items.forEach(function (o) {
lines.push('　　- ［' + ageText(ageInfo(o)) + '］ ' + o.date + ' ' + o.id + ' ' + (o.products? o.products.join(' / '): '商品名未取得') + ' ×' + (o.qty || 1) + ' ' + yen(o.amount) + ' ' + (o.shipping || '') + ' ' + (o.method || ''));
});
});
return lines.join('\n');
}

// ---- panel ----
function render() {
var old = document.getElementById(PANEL_ID);
var reviewView = readReviewPanel(old, shopIdFromUrl());
if (old) old.remove();
var table = ordersTable();
if (!table) return;
var list = waitingOrders();
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1);}, 0);
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0);}, 0);

var panel = document.createElement('div');
panel.id = PANEL_ID;
panel.mssReviewShop = storeShop;
panel.style.cssText = 'border:2px solid #e60012;background:#fff;padding:14px 16px;margin:12px 0;border-radius:8px;font-size:14px;line-height:1.6;color:#222;';
var html = '<div style="font-size:17px;font-weight:bold;">📦 発送待ちまとめ：' + list.length + '件・' + totalQty + '個・' + yen(totalAmt) + ' <span style="font-size:12px;color:#888;font-weight:normal;">v' + SCRIPT_VERSION + '</span></div>';
html += '<div style="color:#666;font-size:12px;">今回の一覧でメルカリ上の「発送待ち」を確認した注文だけを集計。実際の引き渡し状況は判定できません。発送前に公式の注文詳細を確認してください。</div>';
html += reviewHtml(reviewView);
var dp = destProgress();
if (list.length && dp.got < dp.total && destState.running) {
html += '<div style="margin-top:8px;">お届け先タブを読み込み中…（' + (destState.done || 0) + 'ページ目・取得済み ' + dp.got + '/' + dp.total + '件）'
+ '<div style="background:#eee;border-radius:4px;height:10px;margin-top:4px;"><div style="background:#e60012;height:10px;border-radius:4px;width:' + dp.pct + '%;"></div></div></div>';
} else if (list.length && dp.got < dp.total && destState.finished) {
html += '<div style="margin-top:8px;color:#b26a00;">お届け先を取得できなかった注文が ' + (dp.total - dp.got) + '件あります（取得済み ' + dp.got + '/' + dp.total + '件）。「お届け先を再取得」で再試行できます。' + (destState.error ? '（' + escapeHtml(destState.error) + '）' : '') + '</div>';
} else if (list.length && destState.finished) {
html += '<div style="margin-top:8px;color:#2a7d2a;">お届け先の取得が完了しました（100%）' + (function () { var h = list.filter(function (o) { return !o.dest && o.destHidden; }).length; return h ? '　※' + h + '件はメルカリ側で住所が非表示（らくらくメルカリ便の匿名配送・支払い待ちなど）' : ''; })() + '</div>';
}
var lv = [0, 0, 0, 0];
list.forEach(function (o) { var a = ageInfo(o); if (a) lv[a.level]++; });
html += '<div style="margin-top:8px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;">'
+ (lv[3] ? '<span style="background:' + AGE_BG[3] + ';color:' + AGE_TEXT[3] + ';font-weight:bold;padding:2px 8px;border-radius:4px;">⛔ 期限超過 ' + lv[3] + '件</span>' : '')
+ (lv[2] ? '<span style="background:' + AGE_BG[2] + ';color:' + AGE_TEXT[2] + ';font-weight:bold;padding:2px 8px;border-radius:4px;">🔴 今日が期限 ' + lv[2] + '件</span>' : '')
+ (lv[1] ? '<span style="background:' + AGE_BG[1] + ';color:' + AGE_TEXT[1] + ';font-weight:bold;padding:2px 8px;border-radius:4px;">⚠ 期限まであと1日 ' + lv[1] + '件</span>' : '')
+ (!lv[1] && !lv[2] && !lv[3] && list.length ? '<span style="color:#2a7d2a;">期限が迫っている注文はありません</span>' : '')
+ '<label style="font-size:12px;color:#555;">発送期限：<select data-ms="deadline" style="font-size:12px;">'
+ [[2, '1〜2日で発送'], [3, '2〜3日で発送'], [7, '4〜7日で発送']].map(function (c) { return '<option value="' + c[0] + '"' + (deadlineDays() === c[0] ? ' selected' : '') + '>' + c[0] + '日目まで（' + c[1] + '）</option>'; }).join('')
+ '</select></label><span style="font-size:12px;color:#888;">注文日を0日目として数えた目安</span></div>';
if (!list.length) {
html += '<div style="margin-top:8px;">発送待ちの注文が読み取れていません。発送待ちフィルターで一覧を開いてください。</div>';
} else {
html += '<table style="width:100%;border-collapse:collapse;margin-top:10px;font-size:14px;"><thead><tr>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">経過（注文が早い順）</th>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">購入者（氏名）</th>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">お届け先</th>'
+ '<th style="text-align:right;border-bottom:1px solid #ccc;padding:4px;">件数</th>'
+ '<th style="text-align:right;border-bottom:1px solid #ccc;padding:4px;">個数</th>'
+ '<th style="text-align:right;border-bottom:1px solid #ccc;padding:4px;">金額</th>'
+ '<th style="text-align:left;border-bottom:1px solid #ccc;padding:4px;">配送方法</th></tr></thead><tbody>';
groups.forEach(function (g, gi) {
var ga = groupAge(g);
html += '<tr style="background:' + groupColor(g, gi) + ';"><td style="padding:4px;border-bottom:1px solid #eee;' + ageEdge(ga) + ageCellBg(ga) + '">' + ageBar(ga) + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;">' + escapeHtml(buyerLabel(g)) + '</td>'
+ '<td style="padding:4px;border-bottom:1px solid #eee;">' + escapeHtml(g.dest || (destState.running? 'お届け先を取得中…': destLabel(g))) + '</td>'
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
+ '<button type="button" data-ms="print-confirm" style="padding:6px 10px;cursor:pointer;font-weight:bold;">🖨 確認用A4印刷</button>'
+ (destState.finished && dp.got < dp.total? '<button type="button" data-ms="dest" style="padding:6px 10px;cursor:pointer;">お届け先を再取得</button>': '')
+ '<button type="button" data-ms="pages" style="padding:6px 10px;cursor:pointer;">全ページ読み込む</button>'
+ '<button type="button" data-ms="products" style="padding:6px 10px;cursor:pointer;">商品名を取得</button>'
+ '<button type="button" data-ms="copy" style="padding:6px 10px;cursor:pointer;">まとめをコピー</button>'
+ '<button type="button" data-ms="clear" style="padding:6px 10px;cursor:pointer;">保存データを消す</button>'
+ '<span data-ms="msg" style="align-self:center;color:#666;"></span></div>'
+ '<div style="margin-top:6px;color:#888;font-size:12px;">スクリプト v' + SCRIPT_VERSION + '　更新：Tampermonkey</div>';
panel.innerHTML = html;
table.parentElement.insertBefore(panel, table);
restoreReviewFocus(panel, reviewView);

panel.querySelector('[data-ms="fullscreen"]').addEventListener('click', openFullscreen);
panel.querySelector('[data-ms="print-confirm"]').addEventListener('click', function () { printConfirmList(waitingOrders()); });
var dlSel = panel.querySelector('[data-ms="deadline"]');
if (dlSel) dlSel.addEventListener('change', function () { store.deadlineDays = parseInt(dlSel.value, 10); saveStore(store); render(); });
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
store = { orders: {}, deadlineDays: store.deadlineDays }; checked.clear(); visibleIds.clear(); saveStore(store); render();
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
html += reviewHtml();
html += '<table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:16px;"><thead><tr>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">経過（注文が早い順）</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">購入者（氏名）</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">配送先</th>'
+ '<th style="text-align:right;border-bottom:2px solid #222;padding:8px;">件数</th>'
+ '<th style="text-align:right;border-bottom:2px solid #222;padding:8px;">個数</th>'
+ '<th style="text-align:right;border-bottom:2px solid #222;padding:8px;">金額</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">配送方法</th>'
+ '<th style="text-align:left;border-bottom:2px solid #222;padding:8px;">発送手続き</th></tr></thead><tbody>';
groups.forEach(function (g, gi) {
var ga = groupAge(g);
html += '<tr style="background:' + groupColor(g, gi) + ';"><td style="padding:10px 8px;border-bottom:1px solid #ddd;' + ageEdge(ga) + ageCellBg(ga) + '">' + ageBar(ga, true) + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;font-weight:bold;">' + escapeHtml(buyerLabel(g)) + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;">' + escapeHtml(g.dest || destLabel(g)) + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;text-align:right;">' + g.orders + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;text-align:right;">' + g.qty + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;text-align:right;">' + yen(g.amount) + '</td>'
+ '<td style="padding:10px 8px;border-bottom:1px solid #ddd;">' + escapeHtml(Object.keys(g.methods).join('、')) + '</td><td style="border-bottom:1px solid #ddd;"></td></tr>';
g.items.forEach(function (o) {
var oa = ageInfo(o);
html += '<tr style="' + (oa && oa.level >= 1 && !oa.unpaid ? 'background:' + AGE_BG[oa.level] + ';' : '') + '"><td style="padding:6px 8px;border-bottom:1px solid #eee;' + ageEdge(oa) + '">' + ageBar(oa) + '</td>'
+ '<td style="padding:6px 8px 6px 24px;border-bottom:1px solid #eee;color:#555;font-size:14px;" colspan="2">' + escapeHtml(o.date + '　' + o.id + '　' + (o.products ? o.products.join(' / ') : '')) + '</td>'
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
+ '<button type="button" data-ms="print-confirm" style="padding:10px 16px;cursor:pointer;font-weight:bold;">🖨 確認用A4印刷（住所・ニックネーム・商品・個数）</button>'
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
overlay.querySelector('[data-ms="print-confirm"]').addEventListener('click', function () { printConfirmList(waitingOrders()); });
overlay.querySelectorAll('[data-ship]').forEach(function (b) {
b.addEventListener('click', function () {
if (orderState(store.orders[orderKey(b.getAttribute('data-order'))]) !== 'waiting') return;
try { sessionStorage.setItem(SHIP_KEY, JSON.stringify({ orderId: b.getAttribute('data-order'), method: b.getAttribute('data-ship') })); } catch (e) {}
location.href = '/seller/shops/' + shopIdFromUrl() + '/orders/' + b.getAttribute('data-order');
});
});
}

function shipButtons(o) {
if (orderState(o) !== 'waiting') return '';
if ((o.method || '').indexOf('らくらくメルカリ便') === -1) return '';
var oid = (o.id || '').replace(/^order_/, '');
var bs = 'type="button" data-order="' + oid + '" style="padding:4px 8px;cursor:pointer;font-size:13px;margin-right:4px;"';
return '<button ' + bs + ' data-ship="seven">セブンで発送</button>'
+ '<button ' + bs + ' data-ship="office">ヤマト営業所</button>'
+ '<button ' + bs + ' data-ship="pickup">集荷を依頼</button>';
}

// ---- A4印刷（インク節約: 塗りつぶしなし・白黒。グループがページをまたぐと名前・住所が次ページの先頭にも繰り返される） ----
// 文字は小さめ（本文8.5pt）、余白も詰めて1枚に多く収める。列幅は全グループで共通（table-layout:fixed）。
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
+ '#mss-print-root{display:block!important;font-family:sans-serif;color:#000;font-size:8.5pt;line-height:1.3}'
+ '#mss-print-root .head{margin:0 0 3pt;font-size:7.5pt}'
+ '#mss-print-root .head b{font-size:10.5pt;margin-right:6pt}'
+ '#mss-print-root .grp{break-inside:avoid;margin-bottom:3pt}'
+ '#mss-print-root table{border-collapse:collapse;width:100%;table-layout:fixed}'
+ '#mss-print-root thead{display:table-header-group}'
+ '#mss-print-root tr{break-inside:avoid}'
+ '#mss-print-root th,#mss-print-root td{border:0.5pt solid #888;padding:1pt 3pt;text-align:left;font-weight:normal;vertical-align:top;overflow-wrap:anywhere}'
+ '#mss-print-root .colhead th{border:none;border-bottom:0.75pt solid #000;font-size:7.5pt;font-weight:bold;padding:0 3pt 1pt}'
+ '#mss-print-root .gh th{font-weight:bold;font-size:9pt;padding:1.5pt 3pt;border-bottom:0.75pt solid #000;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
+ '#mss-print-root .gh .lbl{background:#fff;padding:0 4pt;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
+ '#mss-print-root .ck{text-align:center}'
+ '#mss-print-root .num{text-align:right;white-space:nowrap}'
+ '#mss-print-root .due{font-weight:bold}'
+ '@page{size:A4;margin:8mm}'
+ '}');
}

// グループ見出しの模様（塗りつぶしの代わり）。薄い灰色の細線で、隣り合う購入者を見分けられるよう順に変える
var PRINT_HATCHES = [
'repeating-linear-gradient(45deg,#aaa 0 0.6pt,transparent 0.6pt 4pt)',
'repeating-linear-gradient(-45deg,#aaa 0 0.6pt,transparent 0.6pt 4pt)',
'repeating-linear-gradient(0deg,#aaa 0 0.6pt,transparent 0.6pt 3.5pt)',
'repeating-linear-gradient(90deg,#aaa 0 0.6pt,transparent 0.6pt 3.5pt)',
'repeating-linear-gradient(45deg,#bbb 0 0.5pt,transparent 0.5pt 5pt),repeating-linear-gradient(-45deg,#bbb 0 0.5pt,transparent 0.5pt 5pt)',
'radial-gradient(circle,#999 0.7pt,transparent 0.9pt) 0 0/4pt 4pt'
];
// 印刷用の短い経過表示（絵文字なし）
function printAgeText(o) {
var a = ageInfo(o);
if (!a) return '';
return a.days + '日目' + (a.unpaid ? ' 支払待ち' : a.level === 3 ? ' ★超過' + (a.days - deadlineDays()) + '日' : a.level === 2 ? ' ★今日期限' : a.level === 1 ? ' あと1日' : '');
}
var PRINT_COLS = '<colgroup><col style="width:12pt"><col style="width:66pt"><col><col style="width:26pt"><col style="width:46pt"><col style="width:90pt"></colgroup>';

function buildPrintHtml(list) {
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1); }, 0);
var totalAmt = list.reduce(function (s, o) { return s + (o.amount || 0); }, 0);
var now = new Date();
var dateStr = now.getFullYear() + '/' + (now.getMonth() + 1) + '/' + now.getDate() + ' ' + ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
var html = '<div class="head"><b>発送待ちリスト</b>' + dateStr + '　' + list.length + '件・' + totalQty + '個・' + yen(totalAmt) + '　※1注文=1梱包。封の前に商品名・サイズ・個数を声に出して確認</div>';
html += '<table class="colhead">' + PRINT_COLS + '<thead><tr><th class="ck">✓</th><th>経過</th><th>商品</th><th class="num">数量</th><th class="num">金額</th><th>配送方法</th></tr></thead></table>';
groups.forEach(function (g, gi) {
html += '<div class="grp"><table>' + PRINT_COLS + '<thead>'
+ '<tr class="gh"><th colspan="6" style="background:' + PRINT_HATCHES[gi % PRINT_HATCHES.length] + ';"><span class="lbl">' + escapeHtml(buyerLabel(g)) + (g.dest ? '　' + escapeHtml(g.dest) : '　（' + escapeHtml(destLabel(g)) + '）') + '　／　' + g.orders + '件・' + g.qty + '個・' + yen(g.amount) + '</span></th></tr>'
+ '</thead><tbody>';
g.items.forEach(function (o) {
var name = (o.products && o.products.length) ? o.products.join(' / ') : (o.product || '');
var a = ageInfo(o);
html += '<tr><td class="ck">□</td><td' + (a && a.level >= 2 ? ' class="due"' : '') + '>' + escapeHtml(printAgeText(o)) + '</td><td>' + escapeHtml(name) + '</td><td class="num">' + (o.qty || 1) + '</td><td class="num">' + yen(o.amount || 0) + '</td><td>' + escapeHtml(o.method || '') + '</td></tr>';
});
html += '</tbody></table></div>';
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


// ---- 確認用A4印刷（発送先住所・ニックネーム・商品名・個数） ----
// 梱包・発送前の照合用。購入者ごとにまとめ、注文ごとに1行。チェック欄つき。
function buildConfirmHtml(list) {
var groups = groupByBuyer(list);
var totalQty = list.reduce(function (s, o) { return s + (o.qty || 1); }, 0);
var now = new Date();
var dateStr = now.getFullYear() + '/' + (now.getMonth() + 1) + '/' + now.getDate() + ' ' + ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
var html = '<div class="head"><b>発送確認リスト</b>' + dateStr + '　' + list.length + '件・' + totalQty + '個　※封の前に商品名・個数を声に出して確認。同じ購入者はまとめて1梱包</div>';
html += '<table><colgroup><col style="width:16pt"><col style="width:30%"><col style="width:15%"><col style="width:52pt"><col><col style="width:34pt"></colgroup>'
+ '<thead><tr class="colhead"><th class="ck">✓</th><th>発送先住所</th><th>ニックネーム</th><th>略記号</th><th>商品名</th><th class="num">個数</th></tr></thead><tbody>';
groups.forEach(function (g, gi) {
g.items.forEach(function (o, oi) {
var name = (o.products && o.products.length) ? o.products.join(' / ') : (o.product || '');
html += '<tr' + (gi % 2 ? ' class="alt"' : '') + '>'
+ '<td class="ck">□</td>'
+ '<td>' + (oi === 0 ? escapeHtml(g.dest || destLabel(g)) + (g.names && g.names.length ? '<br>' + escapeHtml(g.names.join('・')) + ' 様' : '') : '') + '</td>'
+ '<td>' + (oi === 0 ? '<b>' + escapeHtml(g.buyer) + '</b>' : '') + '</td>'
+ '<td style="font-family:monospace;font-weight:bold;">' + escapeHtml((o.products && o.products.length ? o.products : [name]).map(function (pn) { return productCodeFor(pn) || '要確認'; }).filter(function (c, i, a) { return a.indexOf(c) === i; }).join(' ')) + '</td>'
+ '<td>' + escapeHtml(name) + '</td>'
+ '<td class="num"><b>' + (o.qty || 1) + '</b></td></tr>';
});
if (g.items.length > 1) {
html += '<tr class="sum' + (gi % 2 ? ' alt' : '') + '"><td></td><td colspan="4" style="text-align:right;">合計（' + g.orders + '件）</td><td class="num"><b>' + g.qty + '</b></td></tr>';
}
});
html += '</tbody></table>';
return html;
}
function printConfirmList(list) {
setPrintStyle('#mss-print-root{display:none}'
+ '@media print{'
+ 'body>*:not(#mss-print-root){display:none!important}'
+ '#mss-print-root{display:block!important;font-family:sans-serif;color:#000;font-size:10pt;line-height:1.4}'
+ '#mss-print-root .head{margin:0 0 4pt;font-size:8pt}'
+ '#mss-print-root .head b{font-size:13pt;margin-right:6pt}'
+ '#mss-print-root table{border-collapse:collapse;width:100%;table-layout:fixed}'
+ '#mss-print-root thead{display:table-header-group}'
+ '#mss-print-root tr{break-inside:avoid}'
+ '#mss-print-root th,#mss-print-root td{border:0.5pt solid #888;padding:2.5pt 4pt;text-align:left;font-weight:normal;vertical-align:top;overflow-wrap:anywhere}'
+ '#mss-print-root .colhead th{border-bottom:1pt solid #000;font-size:9pt;font-weight:bold;background:#eee;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
+ '#mss-print-root .alt td{background:#f4f4f4;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
+ '#mss-print-root .sum td{border-top:1pt solid #000;font-weight:bold}'
+ '#mss-print-root .ck{text-align:center}'
+ '#mss-print-root .num{text-align:right;white-space:nowrap}'
+ '@page{size:A4;margin:10mm}'
+ '}');
var root = document.getElementById('mss-print-root');
if (!root) {
root = document.createElement('div');
root.id = 'mss-print-root';
document.body.appendChild(root);
}
root.innerHTML = buildConfirmHtml(list);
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
var firstBefore = txt(firstRow());
next.click();
// 表が更新されるまで待つ
for (var w = 0; w < 20; w++) {
await sleep(300);
var firstNow = txt(firstRow());
if (firstNow && firstNow!== firstBefore) break;
}
var key = txt(firstRow());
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

// ---- 商品名: サイトの一覧データから自動で入る。足りないときは全ページを送って読み込ませる ----
async function fetchProductNames() {
var missing = waitingOrders().filter(function (o) { return !(o.products && o.products.length); }).length;
if (!missing) { setMsg('商品名はすべて取得済みです'); return; }
await loadAllPages();
var still = waitingOrders().filter(function (o) { return !(o.products && o.products.length); }).length;
setMsg(still ? '商品名を取れなかった注文が ' + still + '件あります（ページを再読み込みすると取れることがあります）' : '商品名をすべて取得しました');
}

// 40面ラベル印刷は「メルカリShops｜らくらく集荷・40面ラベル」に一本化（v1.10.20で削除）。商品略号は確認用A4印刷で使うため残す。
// 商品略号（5文字ローマ字）。正本はリポジトリの product-codes.json（Muse / Claude Code / Codex 共通）。変えたら両方更新。
var PRODUCT_CODES = [
{ kw: ['ベイビーバナナ'], code: 'BBANX', exact: ['フルーツマーケットベイビーバナナ', 'ねっとりヨーグルトベイビーバナナ', 'フルーツマーケットねっとりヨーグルトベイビーバナナ'] },
{ kw: ['抹茶', 'スフレ'], size: 'M', code: 'MCSLM' },
{ kw: ['抹茶', 'スフレ'], size: 'L', code: 'MCSLL' },
{ kw: ['抹茶', 'スフレ'], size: 'S', code: 'MCSLS' },
{ kw: ['いちご', 'スフレ'], size: 'M', code: 'ICSLM' },
{ kw: ['いちご', 'スフレ'], size: 'L', code: 'ICSLL' },
{ kw: ['いちご', 'スフレ'], size: 'S', code: 'ICSLS' },
{ kw: ['プレーン', 'スフレ'], size: 'L', code: 'PLSLL' },
{ kw: ['プレーン', 'スフレ'], size: 'M', code: 'PLSLM' },
{ kw: ['プレーン', 'スフレ'], size: 'S', code: 'PLSLS' },
{ kw: ['チョコ', 'スフレ'], code: 'CHSLX' },
{ kw: ['シーソルト'], size: 'M', code: 'SSSLM' },
{ kw: ['シーソルト'], code: 'SSSLX' },
{ kw: ['タロ芋'], size: 'M', code: 'TRSLM' },
{ kw: ['タロ芋'], code: 'TRSLX' },
{ kw: ['ストロベリー'], code: 'STSLX' },
{ kw: ['いちごショートケーキ', 'スライス'], code: 'ISCSL' },
{ kw: ['いちごショートケーキ'], code: 'ISCKH' },
{ kw: ['スイート・ハート'], code: 'CKSHX' },
{ kw: ['バニラ・スワール'], code: 'CKVSX' },
{ kw: ['クリーミー・ブロッサム'], code: 'CKCBX' },
{ kw: ['極み', '鮨'], code: 'KIWSX' },
{ kw: ['ホットドリアン'], code: 'HTDRX' },
{ kw: ['ミルクパフ'], code: 'MKPFX' },
{ kw: ['プリンクリームわん'], code: 'PRWNX' },
{ kw: ['ストッキング'], code: 'STWNX' },
{ kw: ['クリームわん'], code: 'CRMWN' },
{ kw: ['抹茶アイス'], size: 'S', code: 'PMAIS' },
{ kw: ['抹茶アイス'], size: 'M', code: 'PMAIM' },
{ kw: ['抹茶アイス'], size: 'L', code: 'PMAIL' },
{ kw: ['特濃牛乳アイス'], size: 'S', code: 'TNGIS' },
{ kw: ['トーストスティック'], code: 'TSSTX' },
{ kw: ['もこもこ山'], code: 'MKYMX' },
{ kw: ['図鑑'], code: 'MRZKX' },
{ kw: ['メロイア'], code: 'MRNBX' },
{ kw: ['ミニランド'], code: 'MNLDX' },
{ kw: ['追加送料'], code: 'TSORY' },
{ kw: ['フェイラー'], code: 'FLTBX' },
{ kw: ['誕生石'], code: 'TNJSX' },
{ kw: ['スターウィッシュツリー'], code: 'SWTRX' },
{ kw: ['クリームまみれ大福'], code: 'CMDFX' },
{ kw: ['モメンドウフ'], code: 'MMDFX' },
{ kw: ['おにぎり'], code: 'NGNGX' },
{ kw: ['メロジョイの日'], code: 'MJNHX' },
{ kw: ['ジンジャーブレッド'], code: 'CJGBX' },
{ kw: ['大変身'], code: 'CEVHX' },
{ kw: ['ハートケーキ'], code: 'BHCKX' },
{ kw: ['あわあわ', '石鹸'], code: 'AWSKX' },
{ kw: ['あわあわ', 'スポンジ'], code: 'AWSPX' },
{ kw: ['マジックパウダー'], code: 'MJPDX' }
];
// 未登録の種類・サイズ・セットを既知の単品と取り違えない。exact 行だけ、既知の装飾を除いて完全一致させる。
function exactProductTitle(name) {
return name.replace(/[\s\u200B\uFEFF]/g, '')
.replace(/^(?:【(?:新品・?未開封(?:[\/・]宅急便コンパクト(?:配送)?)?|宅急便コンパクト(?:配送)?)】)+/, '')
.replace(/^(?:Mellojoy|メロジョイ)/i, '')
.replace(/×[1-9]\d*$/, '')
.replace(/ベ(?:イ)?ビー[・-]?バナナ/g, 'ベイビーバナナ')
.replace(/(マーケット|ヨーグルト)[・‐‑–—−-]/g, '$1');
}
function productCodeFor(name) {
if (!name) return '';
name = name.normalize('NFKC');
var title = exactProductTitle(name);
var sm = name.match(/(?:^|[^A-Za-z])([SML])\s*サイズ/) || name.match(/サイズ\s*[:：]?\s*([SML])(?![A-Za-z])/);
var size = sm ? sm[1] : '';
for (var i = 0; i < PRODUCT_CODES.length; i++) {
var r = PRODUCT_CODES[i];
if (r.size && r.size !== size) continue;
var candidate = r.exact ? title : name;
var ok = true;
for (var j = 0; j < r.kw.length; j++) { if (candidate.indexOf(r.kw[j]) === -1) { ok = false; break; } }
if (ok) return r.exact && r.exact.indexOf(candidate) === -1 ? '' : r.code;
}
return '';
}
// ---- run ----
function init() {
// 隠れたiframeの中で動いたときは、表を読むだけでパネルは出さない（入れ子防止）
if (window.top !== window.self) {
var tries0 = 0;
var timer0 = setInterval(function () {
tries0++;
if (firstRow()) { clearInterval(timer0); parseTable(); }
else if (tries0 > 40) { clearInterval(timer0); }
}, 500);
return;
}
try { runShipAutomation(); } catch (e) {}
initPanel();
try { initDestAugment(); } catch (e) {}
}
// ---- お届け先タブの氏名の下にニックネーム・数量・購入日時を足す ----
function fmtDateTime(sec) {
var d = new Date(sec * 1000);
var mm = ('0' + d.getMinutes()).slice(-2);
return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + mm;
}
function augmentDestTable() {
var table = ordersTable();
if (!table) return;
var rows = table.querySelectorAll('tr');
if (!rows.length) return;
var heads = rows[0].querySelectorAll('th,td');
var nameIdx = -1;
for (var i = 0; i < heads.length; i++) { if (txt(heads[i]) === '氏名') nameIdx = i; }
if (nameIdx < 0) return;
var data = null;
try { data = reactDataOfTable(table); } catch (e) {}
var map = {};
(data || []).forEach(function (row) {
var node = row && row.order;
if (!node || !node.id) return;
var qt = 0;
(node.orderProducts || []).forEach(function (p) { qt += p.quantity || 0; });
if (!qt) (node.shippingSegments || []).forEach(function (seg) {
(seg.orderProducts || []).forEach(function (p) { qt += p.quantity || 0; });
});
map[orderKey(node.id)] = { buyer: node.customerInfo && node.customerInfo.nickname, qty: qt, openedAt: node.openedAt };
});
for (var r = 1; r < rows.length; r++) {
var cells = rows[r].querySelectorAll('td');
if (cells.length <= nameIdx) continue;
var link = rows[r].querySelector('a[href*="/orders/"]');
var m = link && (link.getAttribute('href') || '').match(/\/orders\/(order_[A-Za-z0-9]+)/);
if (!m) continue;
var info = map[m[1]];
if (!info) {
var o = store.orders[m[1]];
if (o) info = { buyer: o.buyer, qty: 0, openedAt: o.openedAt };
}
if (!info) continue;
var parts = [];
if (info.buyer) parts.push(info.buyer);
if (info.qty) parts.push(info.qty + '個');
if (info.openedAt) parts.push(fmtDateTime(info.openedAt));
if (!parts.length) continue;
var cell = cells[nameIdx];
var key = m[1] + '|' + parts.join('|');
var existing = cell.querySelector('.mss-extra');
if (existing && existing.getAttribute('data-key') === key) continue;
if (existing) existing.remove();
var div = document.createElement('div');
div.className = 'mss-extra';
div.setAttribute('data-key', key);
div.style.cssText = 'font-size:12px;color:#555;margin-top:2px;white-space:nowrap;';
div.textContent = parts.join(' ・ ');
cell.appendChild(div);
}
}
function initDestAugment() {
setInterval(function () { try { refreshOrdersTable(); augmentDestTable(); } catch (e) {} }, 1000);
}
// フィルター切替・ページ送りで表が変わったら再集計する（タブ切替で表が作り直されたら付け直す）
var tableObserver = null, observedTable = null;
function refreshOrdersTable() {
if (!tableObserver || destState.running) return;
var table = /\/seller\/shops\/[^/]+\/orders\/?$/.test(location.pathname) ? ordersTable() : null;
if (observedTable === table && storeShop === shopIdFromUrl()) return;
selectShop();
if (!table) {
tableObserver.disconnect();
observedTable = null;
var panel = document.getElementById(PANEL_ID);
if (panel) panel.remove();
return;
}
parseTable();
render();
attachObserver();
}
function attachObserver() {
if (tableObserver) tableObserver.disconnect();
tableObserver = new MutationObserver(function () {
parseTable();
render();
});
var table = ordersTable();
observedTable = table;
if (table) tableObserver.observe(table, { childList: true, subtree: true, characterData: true });
}
function initPanel() {
var tries = 0;
var timer = setInterval(function () {
tries++;
if (firstRow()) {
clearInterval(timer);
parseTable();
render();
fetchDestinations();
attachObserver();
} else if (tries > 120) {
clearInterval(timer);
}
}, 500);
}
init();
})();
