// ==UserScript==
// @name Mercari Shops 発送待ちまとめ
// @namespace https://mercari-shops.com/
// @version 1.10.15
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
var SCRIPT_VERSION = '1.10.15';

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
function ingestOrderNode(node) {
if (!node || !node.id || !(node.orderProducts || node.primaryShippingAddress)) return false;
var orderId = 'order_' + node.id;
var waiting = !node.status || node.status === 'STATUS_WAITING_SHIPPING' || node.status === 'STATUS_WAITING_PAYMENT';
if (!waiting) {
// 発送済み・キャンセルなど。保存済みなら発送待ちから外す。新しくは追加しない
if (store.orders[orderId]) { store.orders[orderId].closed = true; return true; }
return false;
}
var o = store.orders[orderId] || { id: orderId };
o.closed = false;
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
store.orders[orderId] = o;
return true;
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
function ingestFromPage() {
var data = null;
try { data = reactDataOfTable(ordersTable()); } catch (e) {}
if (!data) return 0;
var n = 0, seen = {};
data.forEach(function (row) {
var node = row && row.order;
if (!node || seen[node.id]) return;
seen[node.id] = true;
try { if (ingestOrderNode(node)) n++; } catch (e) {}
});
return n;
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
if (doc === document) ingestFromPage();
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
function waitingOrders() {
return Object.keys(store.orders).map(function (k) { return store.orders[k];})
.filter(function (o) {
// この一覧は発送待ちフィルターで開く想定。発送済みは除外する。
return !o.closed && o.shipping!== '発送済み' && o.status!== '発送済み';
});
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

// ニックネームの横にお届け先の氏名（例：hiro（三浦 英広））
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
if (old) old.remove();
var table = ordersTable();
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
html += '<div style="color:#666;font-size:12px;">このページの表から読み取った内容です。支払い待ちは含みません。商品名・お届け先は一覧データから自動で入ります。</div>';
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
if (inProgress.length) {
html += '<div style="background:#fff3cd;padding:6px 8px;border-radius:4px;margin-top:8px;">⚠️ 配送手続き中の注文が ' + inProgress.length + '件あります（' + inProgress.map(function (o) { return o.id;}).join('、') + '）。二重発送に注意してください。</div>';
}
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
+ '<div style="margin-top:6px;color:#888;font-size:12px;">スクリプト v' + SCRIPT_VERSION + '　更新元：GitHub taka5318/mercari-shops-scripts</div>';
panel.innerHTML = html;
table.parentElement.insertBefore(panel, table);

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
store = { orders: {}, deadlineDays: store.deadlineDays }; saveStore(store); render();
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

// ---- 配送用バーコードを40面ラベルの指定位置に印刷 ----
// 既定はA4全面を横4×縦10に割った40面（1マス52.5×29.7mm）。シートが違う場合は位置選択画面で列・段・寸法・余白を変更できる。
var LABEL_KEY = 'mss-label-settings';
function labelSettings() {
var s = {};
try { s = JSON.parse(localStorage.getItem(LABEL_KEY)) || {}; } catch (e) {}
// A4全面を横4×縦10に割ったシート（1マス52.5×29.7mm、余白なし）が既定
if (s.v !== 2) {
s = { v: 2, cols: 4, rows: 10, w: 52.5, h: 29.7, left: 0, top: 0, offX: 0, offY: 0, pos: s.pos || 0, topMark: s.topMark !== false };
saveLabelSettings(s);
}
return s;
}
function saveLabelSettings(s) { try { localStorage.setItem(LABEL_KEY, JSON.stringify(s)); } catch (e) {} }

// 商品略号（5文字ローマ字）。正本はリポジトリの product-codes.json（Muse / Claude Code / Codex 共通）。変えたら両方更新。
var PRODUCT_CODES = [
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
{ kw: ['いちごショートケーキ', 'スライス'], code: 'ISCSL' },
{ kw: ['いちごショートケーキ'], code: 'ISCKH' },
{ kw: ['スイート・ハート'], code: 'CKSHX' },
{ kw: ['バニラ・スワール'], code: 'CKVSX' },
{ kw: ['クリーミー・ブロッサム'], code: 'CKCBX' },
{ kw: ['極み', '鮨'], code: 'KIWSX' },
{ kw: ['ホットドリアン'], code: 'HTDRX' },
{ kw: ['ミルクパフ'], code: 'MKPFX' },
{ kw: ['クリームわん'], code: 'CRMWN' },
{ kw: ['抹茶アイス'], size: 'S', code: 'PMAIS' },
{ kw: ['抹茶アイス'], size: 'M', code: 'PMAIM' },
{ kw: ['抹茶アイス'], size: 'L', code: 'PMAIL' },
{ kw: ['特濃牛乳アイス'], size: 'S', code: 'TNGIS' },
{ kw: ['トーストスティック'], code: 'TSSTX' },
{ kw: ['もこもこ山'], code: 'MKYMX' },
{ kw: ['メロイア'], code: 'MRNBX' },
{ kw: ['ミニランド'], code: 'MNLDX' },
{ kw: ['追加送料'], code: 'TSORY' },
{ kw: ['フェイラー'], code: 'FLTBX' }
];
function productCodeFor(name) {
if (!name) return '';
name = name.normalize('NFKC');
var sm = name.match(/(?:^|[^A-Za-z])([SML])\s*サイズ/) || name.match(/サイズ\s*[:：]?\s*([SML])(?![A-Za-z])/);
var size = sm ? sm[1] : '';
for (var i = 0; i < PRODUCT_CODES.length; i++) {
var r = PRODUCT_CODES[i];
if (r.size && r.size !== size) continue;
var ok = true;
for (var j = 0; j < r.kw.length; j++) { if (name.indexOf(r.kw[j]) === -1) { ok = false; break; } }
if (ok) return r.code;
}
return '';
}
function orderLabelInfo() {
var m = location.pathname.match(/\/orders\/(order_[A-Za-z0-9]+)/);
var o = m && store.orders[m[1]];
var codes = [];
if (o && o.products) {
o.products.forEach(function (p) {
var c = productCodeFor(p);
if (c && codes.indexOf(c) === -1) codes.push(c);
});
}
if (!codes.length && document.body) {
var c2 = productCodeFor(document.body.innerText || '');
if (c2) codes.push(c2);
}
return { code: codes.join(' '), qty: (o && o.qty) || 1, buyer: (o && o.buyer) || '' };
}

function parseWaybill(bodyText) {
var m = (bodyText || '').match(/送り状番号\s*[:：]?\s*(\d{4}-\d{4}-\d{4}|\d{12})/);
if (!m) return '';
var d = m[1].replace(/-/g, '');
return d.slice(0, 4) + '-' + d.slice(4, 8) + '-' + d.slice(8, 12);
}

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
var w = m.getBoundingClientRect().width || m.naturalWidth || 0;
if (w < 80) continue;
if (m.tagName === 'IMG') src = m.currentSrc || m.src;
else if (m.tagName === 'CANVAS') { try { src = m.toDataURL('image/png'); } catch (e) {} }
else if (m.tagName.toLowerCase() === 'svg') src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(m));
if (src) break;
}
if (!src) return null;
var bodyText = document.body ? document.body.innerText : '';
var numM = bodyText.match(/\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{3}/);
var ukeM = bodyText.match(/受付番号\s*[:：]\s*(\d+)/);
var info = orderLabelInfo();
return { src: src, number: numM ? numM[0] : '', uketsuke: ukeM ? ukeM[1] : '', waybill: parseWaybill(bodyText), code: info.code, qty: info.qty, buyer: info.buyer };
}

function captureWaybillOnly() {
// バーコード画面以外（配送手続き画面など）でも、送り状番号が表示されていればラベルを出せるようにする
if (!/\/orders\//.test(location.pathname)) return null;
var bodyText = document.body ? document.body.innerText : '';
var wb = parseWaybill(bodyText);
if (!wb) return null;
var ukeM = bodyText.match(/受付番号\s*[:：]\s*(\d+)/);
var info = orderLabelInfo();
return { src: '', number: '', uketsuke: ukeM ? ukeM[1] : '', waybill: wb, code: info.code, qty: info.qty, buyer: info.buyer };
}

function printLabel(barcode, s) {
setPrintStyle('#mss-label-root{display:none}'
+ '@media print{'
+ 'body>*:not(#mss-label-root){display:none!important}'
+ 'html,body{margin:0!important;padding:0!important}'
+ '#mss-label-root{display:block!important;position:relative;width:209mm;height:296mm;overflow:hidden;color:#000;font-family:sans-serif}'
+ '#mss-label-root .cell{position:absolute;text-align:center;overflow:hidden}'
+ '#mss-label-root img{display:block;margin:0 auto}'
+ '#mss-label-root .num{font-family:monospace;font-weight:bold}'
+ '#mss-label-root .uke{font-size:7pt}'
+ '#mss-label-root .code{font-family:monospace;font-weight:bold;font-size:11pt;letter-spacing:0}'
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
var imgW = s.w - 10; // ずれ対策: 左右に約5mmの余白
var extraLines = (barcode.waybill ? 1 : 0) + (!barcode.src && barcode.buyer ? 1 : 0);
var imgH = Math.max(8, s.h - 15 - extraLines * 3.2); // ずれ対策: 上下に余白。送り状番号の行ぶんバーコードを低くする
var numPt = s.w >= 44 ? 7 : (s.w >= 38 ? 6 : 5.5);
var html = '';
if (s.topMark) html += '<div class="topmark">▲ 上</div>';
html += '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;padding-top:3mm;box-sizing:border-box;">'
+ (barcode.src ? '<img src="' + barcode.src + '" style="width:' + imgW + 'mm;height:' + imgH + 'mm;object-fit:contain;">' : '')
+ (!barcode.src && barcode.buyer ? '<div style="font-size:11pt;font-weight:bold;line-height:1.3;">' + escapeHtml(barcode.buyer) + '</div>' : '')
+ (barcode.number ? '<div class="num" style="font-size:' + numPt + 'pt;white-space:nowrap;line-height:1.25;">' + escapeHtml(barcode.number) + '</div>' : '')
+ (barcode.waybill ? '<div class="num" style="font-size:9pt;white-space:nowrap;line-height:1.3;">送り状 ' + escapeHtml(barcode.waybill) + '</div>' : '')
+ '<div style="line-height:1.3;">'
+ (barcode.code ? '<span class="code">' + escapeHtml(barcode.code) + (barcode.qty ? ' ×' + barcode.qty : '') + '</span>' : (barcode.qty ? '<span class="code">×' + barcode.qty + '</span>' : ''))
+ (barcode.code && barcode.uketsuke ? '　' : '')
+ (barcode.uketsuke ? '<span class="uke">受付番号 ' + escapeHtml(barcode.uketsuke) + '</span>' : '')
+ '</div>'
+ '</div>';
root.innerHTML = html;
var img = root.querySelector('img');
var printed = false;
function go() { if (printed) return; printed = true; window.print(); }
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
+ '<div style="margin-bottom:8px;">商品略号: <b>' + escapeHtml(barcode.code || '（判定できませんでした）') + (barcode.qty ? ' ×' + barcode.qty : '') + '</b>'
+ (barcode.waybill ? '<br>送り状番号: <b>' + escapeHtml(barcode.waybill) + '</b>' : '')
+ (barcode.uketsuke ? '<br>受付番号: <b>' + escapeHtml(barcode.uketsuke) + '</b>' : '')
+ '</div>'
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
// 画面遷移なしでバーコード画面へ進むことがあるため、URLで判定せず常に見張る
setInterval(function () {
if (document.getElementById('mss-label-btn')) return;
var bc = captureBarcode() || captureWaybillOnly();
if (!bc) return;
var btn = document.createElement('button');
btn.id = 'mss-label-btn';
btn.type = 'button';
btn.textContent = '🏷 40面ラベルに印刷';
btn.style.cssText = 'display:block;margin:14px auto;padding:12px 22px;font-size:16px;font-weight:bold;background:#222;color:#fff;border:none;border-radius:8px;cursor:pointer;';
btn.addEventListener('click', function () {
var b2 = captureBarcode() || captureWaybillOnly();
if (b2) openLabelPicker(b2);
});
var els = document.querySelectorAll('h1,h2,h3,div,span,p');
var anchored = false;
for (var i = 0; i < els.length; i++) {
if (els[i].children.length === 0 && txt(els[i]) === '配送用バーコード') {
els[i].parentNode.insertBefore(btn, els[i].nextSibling);
anchored = true;
break;
}
}
if (!anchored) {
// 送り状番号だけの画面: 「送り状番号」を含む要素の直後にボタンを置く
for (var k = 0; k < els.length; k++) {
if (els[k].children.length === 0 && txt(els[k]).indexOf('送り状番号') !== -1 && els[k].parentNode) {
els[k].parentNode.insertBefore(btn, els[k].nextSibling);
anchored = true;
break;
}
}
}
if (!anchored && document.body) document.body.appendChild(btn);
}, 1000);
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
try { initLabelPrint(); } catch (e) {}
try { initDestAugment(); } catch (e) {}
try { checkForUpdate(); } catch (e) {}
}
// ---- 新しい版の確認（GitHub rawのキャッシュを避けて取得し、あれば右下で知らせる） ----
function checkForUpdate() {
var KEY = 'mss-update-check';
var last = 0;
try { last = parseInt(localStorage.getItem(KEY) || '0', 10); } catch (e) {}
if (Date.now() - last < 10 * 60 * 1000) return;
try { localStorage.setItem(KEY, String(Date.now())); } catch (e) {}
var url = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-shipping-summary.user.js';
fetch(url + '?t=' + Date.now()).then(function (r) { return r.text(); }).then(function (text) {
var m = text.match(/\/\/ @version\s+(\d+(?:\.\d+)*)/);
if (!m) return;
var newer = m[1].split('.').map(Number);
var cur = SCRIPT_VERSION.split('.').map(Number);
var isNewer = false;
for (var i = 0; i < Math.max(newer.length, cur.length); i++) {
if ((newer[i] || 0) > (cur[i] || 0)) { isNewer = true; break; }
if ((newer[i] || 0) < (cur[i] || 0)) break;
}
if (!isNewer) return;
var bar = document.createElement('div');
bar.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:1000001;background:#1f2937;color:#fff;border-radius:10px;padding:12px 14px;font-family:sans-serif;font-size:13px;box-shadow:0 6px 24px rgba(0,0,0,.3);display:flex;gap:10px;align-items:center;';
var msg = document.createElement('span');
msg.textContent = '発送待ちまとめ v' + m[1] + ' が出ています（今 v' + SCRIPT_VERSION + '）';
var btn = document.createElement('button');
btn.type = 'button';
btn.textContent = '更新する';
btn.style.cssText = 'padding:7px 14px;border:none;border-radius:7px;background:#176743;color:#fff;font-weight:bold;cursor:pointer;';
btn.addEventListener('click', function () { window.open(url + '?t=' + Date.now(), '_blank'); });
var close = document.createElement('button');
close.type = 'button';
close.textContent = '×';
close.style.cssText = 'padding:4px 8px;border:none;border-radius:7px;background:transparent;color:#fff;cursor:pointer;font-size:15px;';
close.addEventListener('click', function () { bar.remove(); });
bar.append(msg, btn, close);
document.body.appendChild(bar);
}).catch(function () {});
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
map['order_' + node.id] = { buyer: node.customerInfo && node.customerInfo.nickname, qty: qt, openedAt: node.openedAt };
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
setInterval(function () { try { augmentDestTable(); } catch (e) {} }, 1000);
}
// フィルター切替・ページ送りで表が変わったら再集計する（タブ切替で表が作り直されたら付け直す）
var tableObserver = null;
function attachObserver() {
if (tableObserver) tableObserver.disconnect();
tableObserver = new MutationObserver(function () {
parseTable();
render();
});
var table = ordersTable();
if (table) tableObserver.observe(table, { childList: true, subtree: true});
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
