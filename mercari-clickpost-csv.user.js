// ==UserScript==
// @name         メルカリShops｜クリックポストまとめ申込CSV作成
// @namespace    fc-buppan/clickpost-csv
// @version      1.5.0
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-clickpost-csv.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-clickpost-csv.user.js
// @description  注文一覧から配送方法未定の注文を選んで、クリックポスト「まとめ申込」用CSV（Shift-JIS・上限40件）と、同じ並び順の確認用Excel（住所・商品名・数量つき）をダウンロードします。ブラウザ内だけで動き、注文データを外部に送りません。申込・支払い・発送通知は操作しません。
// @author       Muse
// @match        https://mercari-shops.com/seller/shops/*/orders*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
'use strict';

var VERSION = '1.5.0';
var PANEL_ID = 'fc-clickpost-csv-panel';
var MAX_PER_FILE = 40;
var CSV_HEADER = ['お届け先郵便番号', 'お届け先氏名', 'お届け先敬称', 'お届け先住所1行目', 'お届け先住所2行目', 'お届け先住所3行目', 'お届け先住所4行目', '内容品'];
// ラベルとの照合用。申込用に列を足すとクリックポストに拒否される（2026-12-28 実機:
// 見出しを足すと「ヘッダー情報は変更しないでください。」、データ行だけでも「列の数が不正です。」）ので別ファイルにする。
var CHECK_HEADER = ['No', '受取人', '郵便番号', '住所', 'ニックネーム', '商品名', '数量', '注文番号'];

/* ================= 純粋ロジック（単体テスト対象） ================= */

// Shift-JIS の逆引き表。標準デコーダーから作るので外部通信・外部ライブラリ不要。
// 既存 mercari_shops_shipping.user.js v1.8.31 の sjisLength と同じ方式。
var sjisMap = null;
function buildSjisMap() {
  if (sjisMap) return sjisMap;
  sjisMap = new Map();
  var decoder = new TextDecoder('shift_jis', { fatal: true });
  function add(bytes) {
    try {
      var ch = decoder.decode(Uint8Array.from(bytes));
      if ([...ch].length === 1 && !sjisMap.has(ch)) sjisMap.set(ch, bytes);
    } catch (e) { /* 未定義バイトは使わない */ }
  }
  for (var i = 0; i < 256; i++) add([i]);
  for (var lead = 0x81; lead <= 0xfc; lead++) {
    if (lead > 0x9f && lead < 0xe0) continue;
    for (var trail = 0x40; trail <= 0xfc; trail++) if (trail !== 0x7f) add([lead, trail]);
  }
  return sjisMap;
}
// Shift-JIS バイト長（全角=2、半角=1）。使えない文字は例外。
function sjisLength(text) {
  var map = buildSjisMap();
  var len = 0;
  for (var ch of String(text)) {
    if (!map.has(ch)) throw new Error('クリックポストで使えない文字「' + ch + '」があります。表記を確認してください。');
    len += map.get(ch).length;
  }
  return len;
}
function encodeShiftJis(text) {
  var map = buildSjisMap();
  var bytes = [];
  for (var ch of String(text)) {
    var b = map.get(ch);
    if (!b) throw new Error('クリックポストで使えない文字「' + ch + '」があります。表記を確認してください。');
    for (var i = 0; i < b.length; i++) bytes.push(b[i]);
  }
  return Uint8Array.from(bytes);
}

function normalizeDigits(s) {
  return String(s || '').normalize('NFKC');
}

// 住所を「1行 全角20文字（半角40）以内」×最大4行に分ける。
// 既存 v1.8.31 の splitAddress と同じ規則。元データの改行は行区切りとして尊重する。
function splitAddressLines(address) {
  var lines = [];
  var sources = String(address || '').trim().split(/\r?\n/).filter(function (x) { return x.trim(); });
  sources.forEach(function (source) {
    var line = '', size = 0;
    for (var ch of source.trim()) {
      var w = sjisLength(ch);
      if (size + w > 40) { lines.push(line); line = ''; size = 0; }
      line += ch; size += w;
    }
    if (line) lines.push(line);
  });
  if (!lines.length) throw new Error('住所が空です。');
  if (lines.length > 4) throw new Error('住所が4行を超えています。住所を省略せず、表記を確認してください。');
  while (lines.length < 4) lines.push('');
  return lines;
}

// 1注文分を検証して CSV の1行（8列）にする。order: {postal, name, address, item, honorific?}
function toCsvRow(order) {
  var postal = normalizeDigits(order.postal).replace(/[-‐‑–—ー\s]/g, '');
  var name = String(order.name || '').trim();
  var item = String(order.item || '').trim();
  var honorific = String(order.honorific || '様').trim();
  if (!/^\d{7}$/.test(postal)) throw new Error('郵便番号が7桁ではありません: ' + (order.postal || '(空)'));
  if (!name || /[\r\n\t]/.test(name) || sjisLength(name) > 40) throw new Error('氏名は全角20文字（半角40文字）以内で入力してください: ' + name);
  if (honorific !== '様' && honorific !== '御中' && honorific !== '') throw new Error('敬称は「様」または「御中」です: ' + honorific);
  if (!item || /[\r\n\t]/.test(item) || sjisLength(item) > 30) throw new Error('内容品は全角15文字（半角30文字）以内で入力してください: ' + item);
  var addr = splitAddressLines(order.address);
  return [postal, name, honorific, addr[0], addr[1], addr[2], addr[3], item];
}

function csvEscape(v) {
  var s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// orders（検証済み行の配列）から CSV テキスト（ヘッダー付き・CRLF）を作る
function buildCsvText(rows) {
  if (!rows.length) throw new Error('対象が0件です。');
  if (rows.length > MAX_PER_FILE) throw new Error('1ファイル上限は40件です（' + rows.length + '件）。分割してください。');
  var lines = [CSV_HEADER.join(',')];
  rows.forEach(function (r) { lines.push(r.map(csvEscape).join(',')); });
  return lines.join('\r\n') + '\r\n';
}

// 40件ごとに分割して [{text, count}] を返す
function buildCsvFiles(orders) {
  var files = [];
  for (var i = 0; i < orders.length; i += MAX_PER_FILE) {
    var chunk = orders.slice(i, i + MAX_PER_FILE);
    files.push({ text: buildCsvText(chunk.map(toCsvRow)), count: chunk.length });
  }
  return files;
}

// 注文データから商品ごとの {label, quantity} を取り出す。個数が分からなければ quantity は 0。
// 個数は orderProducts に無く shippingSegments 側だけにあることがある（発送待ちまとめと同じ読み方）。
function lineItemsFromNode(node) {
  function collect(list) {
    var map = new Map();
    (list || []).forEach(function (p) {
      if (!p || !p.name) return;
      var label = p.name + (p.variant && p.variant.name ? '（' + p.variant.name + '）' : '');
      map.set(label, (map.get(label) || 0) + (Number(p.quantity) || 0));
    });
    return map;
  }
  var segmentProducts = [];
  ((node && node.shippingSegments) || []).forEach(function (seg) {
    segmentProducts = segmentProducts.concat((seg && seg.orderProducts) || []);
  });
  var main = collect(node && node.orderProducts);
  var seg = collect(segmentProducts);
  if (!main.size) main = seg;
  return Array.from(main, function (e) { return { label: e[0], quantity: e[1] || seg.get(e[0]) || 0 }; });
}
// 合計個数。1つでも個数不明の商品があれば 0（少ない個数を正しい数として見せない）
function totalQuantity(items) {
  if (!items.length || items.some(function (it) { return !it.quantity; })) return 0;
  return items.reduce(function (sum, it) { return sum + it.quantity; }, 0);
}

// 確認用の表。並び順と40件ごとの区切りは buildCsvFiles と同じ。[{rows, count}] を返す
function buildCheckTables(orders) {
  var files = [];
  for (var i = 0; i < orders.length; i += MAX_PER_FILE) {
    var rows = orders.slice(i, i + MAX_PER_FILE).map(function (o, n) {
      var zip = normalizeDigits(o.postal).replace(/\D/g, '').replace(/^(\d{3})(\d{4})$/, '$1-$2');
      return [n + 1, o.name, zip, o.address, o.buyer, (o.products || []).join(' / ') || '(商品名未取得)', o.quantity || '不明', o.id]
        .map(function (v) { return typeof v === 'number' ? v : String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); });
    });
    files.push({ rows: [CHECK_HEADER].concat(rows), count: rows.length });
  }
  return files;
}

function xmlText(s) {
  return String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// 列幅の目安（半角=1、全角・絵文字=2）。長すぎる列は60で止め、セル内で折り返す
function columnWidth(rows, c) {
  var max = 0;
  rows.forEach(function (row) {
    var w = 0;
    for (var ch of String(row[c])) w += /[\u0020-\u007e\uff61-\uff9f]/.test(ch) ? 1 : 2;
    if (w > max) max = w;
  });
  return Math.min(60, Math.ceil(max * 1.1) + 2);
}
var crcTable = null;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = [];
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  var crc = 0xffffffff;
  for (var i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
// 無圧縮のZIP（xlsxの入れ物）。外部ライブラリを読み込まないため自前で作る
function zipStore(entries) {
  var enc = new TextEncoder(), out = [], central = [], offset = 0;
  function le(value, size) { var a = []; for (var i = 0; i < size; i++) a.push((value >>> (8 * i)) & 255); return a; }
  function push(list, bytes) { for (var i = 0; i < bytes.length; i++) list.push(bytes[i]); }
  entries.forEach(function (e) {
    var name = enc.encode(e[0]), data = enc.encode(e[1]);
    // 展開に必要な版20・UTF-8・無圧縮・日付は1980-01-01固定
    var common = [].concat(le(20, 2), le(0x800, 2), le(0, 2), le(0, 2), le(0x21, 2), le(crc32(data), 4), le(data.length, 4), le(data.length, 4), le(name.length, 2), le(0, 2));
    push(out, le(0x04034b50, 4)); push(out, common); push(out, name); push(out, data);
    push(central, le(0x02014b50, 4)); push(central, le(20, 2)); push(central, common);
    push(central, [].concat(le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(offset, 4))); push(central, name);
    offset = out.length;
  });
  var end = [].concat(le(0x06054b50, 4), le(0, 4), le(entries.length, 2), le(entries.length, 2), le(central.length, 4), le(offset, 4), le(0, 2));
  push(out, central); push(out, end);
  return Uint8Array.from(out);
}
// 確認用Excel。列幅を合わせ、見出しを固定し、A4横1枚の幅に収めて印刷できるようにする。
// 文字は数式ではなく文字列として書くので、購入者名が「=」で始まっても実行されない。
function buildCheckXlsx(rows) {
  var head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  var main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  var rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var pkg = 'http://schemas.openxmlformats.org/package/2006/';
  var type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  var cols = rows[0].map(function (_, c) {
    return '<col min="' + (c + 1) + '" max="' + (c + 1) + '" width="' + columnWidth(rows, c) + '" customWidth="1"/>';
  }).join('');
  var body = rows.map(function (row, y) {
    return '<row r="' + (y + 1) + '">' + row.map(function (v, x) {
      var at = '<c r="' + String.fromCharCode(65 + x) + (y + 1) + '" s="' + (y ? 1 : 2) + '"';
      return typeof v === 'number' ? at + '><v>' + v + '</v></c>'
        : at + ' t="inlineStr"><is><t xml:space="preserve">' + xmlText(v) + '</t></is></c>';
    }).join('') + '</row>';
  }).join('');
  var line = ['left', 'right', 'top', 'bottom'].map(function (k) { return '<' + k + ' style="thin"><color rgb="FFBFBFBF"/></' + k + '>'; }).join('');
  var align = '<alignment vertical="center" wrapText="1"/>';
  return zipStore([
    ['[Content_Types].xml', head + '<Types xmlns="' + pkg + 'content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' + type + 'sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="' + type + 'worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="' + type + 'styles+xml"/></Types>'],
    ['_rels/.rels', head + '<Relationships xmlns="' + pkg + 'relationships"><Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', head + '<workbook xmlns="' + main + '" xmlns:r="' + rel + '"><sheets><sheet name="確認用" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', head + '<Relationships xmlns="' + pkg + 'relationships"><Relationship Id="rId1" Type="' + rel + '/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="' + rel + '/styles" Target="styles.xml"/></Relationships>'],
    ['xl/styles.xml', head + '<styleSheet xmlns="' + main + '"><fonts count="2"><font><sz val="11"/><name val="游ゴシック"/></font><font><b/><sz val="11"/><name val="游ゴシック"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/></border><border>' + line + '</border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">' + align + '</xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' + align + '</xf></cellXfs><cellStyles count="1"><cellStyle name="標準" xfId="0" builtinId="0"/></cellStyles></styleSheet>'],
    ['xl/worksheets/sheet1.xml', head + '<worksheet xmlns="' + main + '"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>' + cols + '</cols><sheetData>' + body + '</sheetData><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>'],
  ]);
}

var PREF_RE = /^(北海道|東京都|京都府|大阪府|(?:青森|岩手|宮城|秋田|山形|福島|茨城|栃木|群馬|埼玉|千葉|神奈川|新潟|富山|石川|福井|山梨|長野|岐阜|静岡|愛知|三重|滋賀|兵庫|奈良|和歌山|鳥取|島根|岡山|広島|山口|徳島|香川|愛媛|高知|福岡|佐賀|長崎|熊本|大分|宮崎|鹿児島|沖縄)県)/;
// 画面表示用に都道府県+市区町村までだけ切り出す（個人情報ルール）
function prefCity(address) {
  var s = String(address || '').replace(/\s+/g, '');
  var m = s.match(PREF_RE);
  if (!m) return '';
  var rest = s.slice(m[0].length);
  var city = rest.match(/^.+?(?:市|区|町|村)/);
  return m[0] + (city ? city[0] : '');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { VERSION, CSV_HEADER, MAX_PER_FILE, sjisLength, encodeShiftJis, splitAddressLines, toCsvRow, buildCsvText, buildCsvFiles, lineItemsFromNode, totalQuantity, buildCheckTables, buildCheckXlsx, columnWidth, prefCity };
  return;
}

/* ================= ここから画面側 ================= */

function txt(el) { return (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim(); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function shopIdFromUrl() {
  var m = location.pathname.match(/\/seller\/shops\/([^\/]+)\//);
  return m ? m[1] : '';
}
function orderKey(value) {
  var id = String(value || '').trim().replace(/^(?:order_)+/, '');
  return /^[a-zA-Z0-9_-]+$/.test(id) ? 'order_' + id : '';
}

// 注文一覧の表（自分と既存スクリプトのパネル内は除く）
function ordersTable() {
  var tables = document.querySelectorAll('table');
  for (var i = 0; i < tables.length; i++) {
    if (!tables[i].closest('#' + PANEL_ID + ', #ms-shipping-summary-panel, #ms-shipping-fullscreen, #mss-print-root')) return tables[i];
  }
  return null;
}
function firstRowText() {
  var t = ordersTable();
  var tr = t && t.querySelector('tbody tr');
  return tr ? txt(tr) : '';
}

// 表を描いている React 部品が持つ注文データ（既存 発送待ちまとめ v1.10.21 と同じ読み方）
function reactDataOfTable(table) {
  if (!table) return null;
  var keys = Object.keys(table);
  var fk = null;
  for (var i = 0; i < keys.length; i++) if (keys[i].indexOf('__reactFiber$') === 0) { fk = keys[i]; break; }
  var f = fk ? table[fk] : null;
  for (var d = 0; f && d < 30; d++, f = f.return) {
    var p = f.memoizedProps;
    if (p && Array.isArray(p.data) && p.data.length && p.data[0] && p.data[0].order && p.data[0].order.id) return p.data;
  }
  return null;
}
// 構造化された宛先（既存 addrFromNode / nameFromNode と同じ取得元）
function recipientFromNode(node) {
  var a = node && (node.primaryShippingAddress || (node.shippingSegments && node.shippingSegments[0]));
  var ad = a && a.address;
  var fn = a && a.fullName;
  var name = fn ? [fn.lastName, fn.firstName].filter(Boolean).join(' ') : '';
  if (!name && node && node.shipping && node.shipping.shippingAddress) {
    var sa = node.shipping.shippingAddress;
    name = [sa.lastName, sa.firstName].filter(Boolean).join(' ');
  }
  if (!ad) return { name: name.trim(), postal: '', address: '' };
  var body = ((ad.state && ad.state.name) || '') + (ad.city || '') + (ad.address1 || '') + (ad.address2 ? '\n' + ad.address2 : '');
  return { name: name.trim(), postal: String(ad.zipCode || ''), address: body };
}
// 現在ページの表＋Reactデータから注文を集める（既存 parseTable の列判定を流用）
function parseCurrentPage(into) {
  var table = ordersTable();
  if (!table) return 0;
  var ths = Array.prototype.slice.call(table.querySelectorAll('thead th'));
  if (!ths.length) ths = Array.prototype.slice.call(table.querySelectorAll('tr th'));
  var col = {};
  ths.forEach(function (th, i) {
    var t = txt(th);
    if (t.indexOf('注文番号') >= 0) col.order = i;
    else if (t.indexOf('購入者') >= 0) col.buyer = i;
    else if (t.indexOf('注文商品') >= 0) col.items = i;
    else if (t.indexOf('購入金額') >= 0) col.amount = i;
    else if (t.indexOf('発送状況') >= 0) col.shipping = i;
    else if (t.indexOf('配送方法') >= 0) col.method = i;
    else if (t.indexOf('ステータス') >= 0 || t === '注文状況' || t === '取引状況') col.status = i;
  });
  if (col.order === undefined) return 0;
  var reactByKey = {};
  var data = null;
  try { data = reactDataOfTable(table); } catch (e) {}
  (data || []).forEach(function (row) {
    var node = row && row.order, key = orderKey(node && node.id);
    if (key) reactByKey[key] = node;
  });
  var n = 0;
  table.querySelectorAll('tbody tr').forEach(function (tr) {
    var tds = tr.querySelectorAll('td');
    if (!tds.length || tds.length <= col.order) return;
    if (txt(tr).indexOf('注文はありません') >= 0) return;
    var link = tds[col.order].querySelector('a');
    var href = link ? link.getAttribute('href') || '' : '';
    var hm = href.match(/\/orders\/([^/?#]+)/);
    var id = orderKey(hm ? hm[1] : txt(link || tds[col.order]));
    if (!id) return;
    var node = reactByKey[id];
    var rec = node ? recipientFromNode(node) : { name: '', postal: '', address: '' };
    var items = lineItemsFromNode(node);
    var qm = col.items !== undefined ? txt(tds[col.items]).match(/合計数量[：:]\s*(\d+)/) : null;
    into.set(id, {
      id: id,
      buyer: col.buyer !== undefined ? txt(tds[col.buyer]) : (node && node.customerInfo && node.customerInfo.nickname) || '',
      amount: col.amount !== undefined ? txt(tds[col.amount]) : '',
      status: col.status !== undefined ? txt(tds[col.status]) : String((node && node.status) || ''),
      shipping: col.shipping !== undefined ? txt(tds[col.shipping]) : '',
      method: col.method !== undefined ? txt(tds[col.method]) : '',
      products: items.map(function (it) { return it.label + (it.quantity ? ' ×' + it.quantity : ''); }),
      quantity: totalQuantity(items) || (qm ? Number(qm[1]) : 0),
      name: rec.name, postal: rec.postal, address: rec.address,
    });
    n++;
  });
  return n;
}

async function waitFor(fn, ms) {
  for (var w = 0; w < ms / 250; w++) {
    try { if (fn()) return true; } catch (e) {}
    await sleep(250);
  }
  return false;
}
function findTab(name) {
  var els = document.querySelectorAll('[role="tab"], button');
  for (var i = 0; i < els.length; i++) if (txt(els[i]) === name) return els[i];
  return null;
}
function tableHeaders() {
  var t = ordersTable();
  return t ? Array.prototype.map.call(t.querySelectorAll('thead th'), txt).join('|') : '';
}

// 全ページを読み切る（既存 fetchDestinations と同じページ送り方式、最大20ページ）
async function scanAllPages(onProgress) {
  var orders = new Map();
  // 基本情報タブへ戻す（配送方法・ステータス列がある表を読むため）
  if (!/配送方法|購入者/.test(tableHeaders())) {
    var basic = findTab('基本情報');
    if (basic) { basic.click(); await waitFor(function () { return /購入者/.test(tableHeaders()); }, 15000); }
  }
  // 1ページ目へ
  for (var bk = 0; bk < 20; bk++) {
    var prev = document.querySelector('button[aria-label="Previous page"]');
    if (!prev || prev.disabled) break;
    var beforeBk = firstRowText();
    prev.click();
    if (!(await waitFor(function () { var now = firstRowText(); return now && now !== beforeBk; }, 8000))) break;
  }
  for (var pg = 0; pg < 20; pg++) {
    parseCurrentPage(orders);
    if (onProgress) onProgress(pg + 1, orders.size);
    var next = document.querySelector('button[aria-label="Next page"]');
    if (!next || next.disabled) break;
    var before = firstRowText();
    next.click();
    var changed = await waitFor(function () { var now = firstRowText(); return now && now !== before; }, 8000);
    if (!changed) break;
  }
  parseCurrentPage(orders);
  return orders;
}

function isUndetermined(o) {
  return /未定/.test(o.method || '');
}
function isWaiting(o) {
  return /発送待ち|STATUS_WAITING_SHIPPING/.test(o.status || '') || /配送手続き待ち|発送手続き待ち/.test(o.shipping || '');
}
function isPaymentWaiting(o) {
  return /支払(?:い)?待ち|STATUS_WAITING_PAYMENT/.test(o.status || '');
}

function downloadBytes(bytes, filename, type) {
  var blob = new Blob([bytes], { type: type || 'text/csv' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
}

/* ================= パネル ================= */

// つかむ所（handle）をドラッグして box を動かす。位置だけをこのブラウザに保存し、画面の外へは出さない。
// ダブルクリックで元の位置に戻す。place(null) は初期位置、place({left,top}) は指定位置。
function makeMovable(box, root, handle, key, place) {
  var want = null, drag = null, moved = false;
  try {
    var saved = JSON.parse(localStorage.getItem(key));
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) want = { left: saved.left, top: saved.top };
  } catch (e) {}
  function apply() {
    if (!want) { place(null); return null; }
    var r = box.getBoundingClientRect(), view = document.documentElement;
    var at = {
      left: Math.max(0, Math.min(want.left, view.clientWidth - r.width)),
      top: Math.max(0, Math.min(want.top, window.innerHeight - r.height)),
    };
    place(at);
    return at;
  }
  function grip(e) {
    var h = e.target.closest && e.target.closest(handle);
    var b = h && e.target.closest('button');
    return h && (!b || b === h) ? h : null; // 見出しの中のボタンは普通に押せるようにする
  }
  root.addEventListener('pointerdown', function (e) {
    moved = false;
    var h = e.button === 0 && grip(e);
    if (!h) return;
    var r = box.getBoundingClientRect();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top };
    try { h.setPointerCapture(e.pointerId); } catch (err) {}
  });
  window.addEventListener('pointermove', function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!moved && Math.abs(dx) + Math.abs(dy) < 6) return;
    moved = true;
    want = { left: drag.left + dx, top: drag.top + dy };
    apply();
  });
  function finish(e) {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    if (!moved) return;
    want = apply();
    try { localStorage.setItem(key, JSON.stringify(want)); } catch (err) {}
  }
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  // 動かした直後のクリックでボタンが押されないようにする
  root.addEventListener('click', function (e) {
    if (moved) { moved = false; e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  root.addEventListener('dblclick', function (e) {
    var h = grip(e);
    if (!h || h.tagName === 'BUTTON') return;
    want = null;
    try { localStorage.removeItem(key); } catch (err) {}
    apply();
  });
  window.addEventListener('resize', apply);
  new ResizeObserver(apply).observe(box);
  apply();
}

var state = { orders: new Map(), selected: new Set(), scanning: false };

function render() {
  var panel = document.getElementById(PANEL_ID);
  if (!panel) return;
  var list = Array.from(state.orders.values());
  var undet = list.filter(isUndetermined);
  var rows = list.map(function (o) {
    var checked = state.selected.has(o.id) ? ' checked' : '';
    var warn = isPaymentWaiting(o) ? ' <span style="color:#c00">支払い待ち</span>'
      : (!o.address ? ' <span style="color:#c00">宛先なし</span>' : '');
    return '<label style="display:flex;gap:6px;align-items:flex-start;padding:4px 0;border-bottom:1px solid #eee;cursor:pointer">'
      + '<input type="checkbox" data-fc-order="' + escapeHtml(o.id) + '"' + checked + ' style="margin-top:3px">'
      + '<span><b>' + escapeHtml(o.buyer || '(購入者不明)') + '</b> ' + escapeHtml(o.amount)
      + ' ／ ' + escapeHtml(o.method || '配送方法不明') + ' ／ ' + escapeHtml(o.status || o.shipping || '')
      + '<br><span style="color:#555">' + escapeHtml(o.products.join(' / ') || '(商品名未取得)')
      + (o.address ? ' ／ ' + escapeHtml(prefCity(o.address)) : '') + '</span>' + warn + '</span></label>';
  }).join('');
  panel.querySelector('[data-fc="summary"]').textContent =
    '読み取り ' + list.length + '件（うち配送方法未定 ' + undet.length + '件）／ 選択中 ' + state.selected.size + '件'
    + (state.selected.size > MAX_PER_FILE ? '（40件ごとに分割ダウンロード）' : '');
  panel.querySelector('[data-fc="list"]').innerHTML = rows || '<div style="color:#666">まだ読み取っていません。「注文を読み取る」を押してください。</div>';
  panel.querySelectorAll('[data-fc-order]').forEach(function (cb) {
    cb.addEventListener('change', function () {
      if (cb.checked) state.selected.add(cb.getAttribute('data-fc-order'));
      else state.selected.delete(cb.getAttribute('data-fc-order'));
      render();
    });
  });
}

function setStatus(msg, isError) {
  var panel = document.getElementById(PANEL_ID);
  if (!panel) return;
  var el = panel.querySelector('[data-fc="status"]');
  el.textContent = msg;
  el.style.color = isError ? '#c00' : '#333';
}

async function onScan() {
  if (state.scanning) return;
  state.scanning = true;
  try {
    setStatus('注文一覧を読み取っています…（ページ送りします）');
    state.orders = await scanAllPages(function (pg, count) {
      setStatus('読み取り中… ' + pg + 'ページ目／累計 ' + count + '件');
    });
    // 初期選択: 配送方法未定 かつ 発送待ち かつ 宛先あり
    state.selected = new Set(Array.from(state.orders.values())
      .filter(function (o) { return isUndetermined(o) && isWaiting(o) && !isPaymentWaiting(o) && o.address; })
      .map(function (o) { return o.id; }));
    setStatus('読み取り完了: ' + state.orders.size + '件。配送方法未定・発送待ちを初期選択しました。内容を確認してからCSVを作成してください。');
  } catch (e) {
    setStatus('読み取りに失敗しました: ' + (e && e.message || e), true);
  } finally {
    state.scanning = false;
    render();
  }
}

function onCreateCsv() {
  var panel = document.getElementById(PANEL_ID);
  var item = panel.querySelector('[data-fc="item"]').value.trim() || '玩具';
  var chosen = Array.from(state.selected).map(function (id) { return state.orders.get(id); }).filter(Boolean);
  if (!chosen.length) { setStatus('対象が選択されていません。', true); return; }
  var errors = [];
  var ok = [];
  chosen.forEach(function (o) {
    if (isPaymentWaiting(o)) { errors.push(o.buyer + '（' + o.id + '）: 支払い待ちのため除外'); return; }
    if (!o.address || !o.name || !o.postal) { errors.push(o.buyer + '（' + o.id + '）: 宛先が取得できていません（匿名配送の可能性）'); return; }
    try {
      toCsvRow({ postal: o.postal, name: o.name, address: o.address, item: item });
      ok.push({ postal: o.postal, name: o.name, address: o.address, item: item, buyer: o.buyer, id: o.id, products: o.products, quantity: o.quantity });
    } catch (e) {
      errors.push(o.buyer + '（' + o.id + '）: ' + e.message);
    }
  });
  if (!ok.length) { setStatus('CSVにできる注文がありません。\n' + errors.join('\n'), true); return; }
  // 誤配送防止（2026-12-26事故対策）: ニックネーム欠落・宛先重複は作成を止める
  var seen = {};
  var dup = [];
  ok.forEach(function (o) {
    if (!o.buyer) dup.push(o.id + ': ニックネームが取得できていません');
    var key = o.postal + '|' + o.name;
    if (seen[key]) dup.push(o.buyer + '／' + o.name + ': 宛先が重複しています（' + seen[key] + '）');
    seen[key] = o.buyer;
  });
  if (dup.length) { setStatus('照合エラーでCSV作成を止めました:\n' + dup.join('\n'), true); return; }
  // ダウンロード前にニックネーム→受取人→市区町村を目視照合させる
  var checkList = ok.map(function (o, i) {
    return (i + 1) + '. ' + o.buyer + ' → ' + o.name + ' ／ ' + prefCity(o.address);
  }).join('\n');
  if (!window.confirm('CSVを作成する前に照合してください（' + ok.length + '件）\nニックネーム → 受取人 ／ 市区町村\n\n' + checkList + '\n\n全件一致していればOK、違えばキャンセルしてください。')) {
    setStatus('キャンセルしました。CSVは作成していません。', true);
    return;
  }
  try {
    var files = buildCsvFiles(ok);
    var checkFiles = buildCheckTables(ok);
    var now = new Date();
    var stamp = now.getFullYear() + ('0' + (now.getMonth() + 1)).slice(-2) + ('0' + now.getDate()).slice(-2)
      + '-' + ('0' + now.getHours()).slice(-2) + ('0' + now.getMinutes()).slice(-2);
    files.forEach(function (f, i) {
      var name = 'clickpost-matome-' + stamp + (files.length > 1 ? '-' + (i + 1) + 'of' + files.length : '') + '.csv';
      downloadBytes(encodeShiftJis(f.text), name);
      downloadBytes(buildCheckXlsx(checkFiles[i].rows), 'check-' + name.replace('clickpost-matome-', '').replace('.csv', '.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    });
    var unknown = ok.filter(function (o) { return !o.products.length || !o.quantity; });
    // 確認用リスト（ニックネーム・都道府県+市区町村のみ。宛先全文は入れない）
    var confirm = ok.map(function (o, i) {
      return (i + 1) + '. ' + o.buyer + ' → ' + o.name + ' ／ ' + prefCity(o.address) + ' ／ ' + o.id;
    }).join('\n');
    setStatus('CSVを作成しました: ' + ok.length + '件（申込用 ' + files.length + 'ファイル＋確認用 ' + checkFiles.length + 'ファイル）。'
      + '\nアップロードするのは「clickpost-matome-」で始まるファイルだけです。「check-」は住所・商品名・数量の確認用Excelです。'
      + (unknown.length ? '\n⚠ 商品名か数量を読み取れなかった注文が ' + unknown.length + '件あります。注文画面で確認してください。' : '')
      + '\nクリックポスト「まとめ申込」でアップロードしてください: https://clickpost.jp/labels/multiple_upload'
      + (errors.length ? '\n除外 ' + errors.length + '件:\n' + errors.join('\n') : '')
      + '\n--- 確認用（CSVの並び順） ---\n' + confirm);
  } catch (e) {
    setStatus('CSV作成に失敗しました: ' + (e && e.message || e), true);
  }
}

function mount() {
  if (document.getElementById(PANEL_ID)) return;
  if (!/\/seller\/shops\/[^/]+\/orders/.test(location.pathname)) return;
  var panel = document.createElement('section');
  panel.id = PANEL_ID;
  panel.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483000;width:min(430px,94vw);max-height:82vh;overflow:auto;'
    + 'background:#fff;color:#222;border:2px solid #781923;border-radius:10px;padding:12px;box-shadow:0 4px 18px rgba(0,0,0,.25);'
    + 'font:13px/1.5 -apple-system,"Hiragino Sans","Noto Sans JP",sans-serif';
  panel.innerHTML =
    '<div data-fc="grip" title="ドラッグで移動・ダブルクリックで元の位置" style="position:sticky;top:-12px;z-index:1;margin:-12px -12px 0;padding:12px 12px 6px;background:#fff;font-weight:700;font-size:14px;cursor:move;user-select:none;touch-action:none">📦 クリックポストまとめ申込CSV作成 v' + VERSION + '</div>'
    + '<div data-fc="summary" style="margin:6px 0;color:#444"></div>'
    + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0">'
    + '<button type="button" data-fc="scan" style="padding:6px 10px;cursor:pointer">注文を読み取る（全ページ）</button>'
    + '<button type="button" data-fc="sel-undet" style="padding:6px 10px;cursor:pointer">未定のみ選択</button>'
    + '<button type="button" data-fc="sel-all" style="padding:6px 10px;cursor:pointer">全選択</button>'
    + '<button type="button" data-fc="sel-none" style="padding:6px 10px;cursor:pointer">選択解除</button>'
    + '</div>'
    + '<label style="display:block;margin:6px 0">内容品 <input type="text" data-fc="item" value="玩具" maxlength="15" style="width:120px;padding:4px"></label>'
    + '<div data-fc="list" style="max-height:38vh;overflow:auto;border:1px solid #ddd;border-radius:6px;padding:6px"></div>'
    + '<button type="button" data-fc="create" style="margin-top:8px;padding:8px 14px;cursor:pointer;font-weight:700">CSVを作成してダウンロード（申込用＋確認用）</button>'
    + '<div data-fc="status" style="margin-top:8px;white-space:pre-wrap"></div>';
  document.body.appendChild(panel);
  makeMovable(panel, panel, '[data-fc="grip"]', 'fcClickpostCsvPanelPos', function (at) {
    panel.style.left = at ? at.left + 'px' : 'auto';
    panel.style.top = at ? at.top + 'px' : 'auto';
    panel.style.right = at ? 'auto' : '12px';
    panel.style.bottom = at ? 'auto' : '12px';
  });
  panel.querySelector('[data-fc="scan"]').addEventListener('click', onScan);
  panel.querySelector('[data-fc="create"]').addEventListener('click', onCreateCsv);
  panel.querySelector('[data-fc="sel-undet"]').addEventListener('click', function () {
    state.selected = new Set(Array.from(state.orders.values())
      .filter(function (o) { return isUndetermined(o) && !isPaymentWaiting(o); }).map(function (o) { return o.id; }));
    render();
  });
  panel.querySelector('[data-fc="sel-all"]').addEventListener('click', function () {
    state.selected = new Set(Array.from(state.orders.keys()));
    render();
  });
  panel.querySelector('[data-fc="sel-none"]').addEventListener('click', function () {
    state.selected.clear();
    render();
  });
  render();
}

// SPA の画面遷移に追随する（既存スクリプトと競合しないよう自前パネルの有無だけ見る）
var observer = new MutationObserver(function () { mount(); });
observer.observe(document.documentElement, { childList: true, subtree: true });
mount();
})();
