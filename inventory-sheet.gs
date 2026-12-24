/**
 * 棚卸し・在庫管理（inventory.user.js）のスプシ連携用 GAS  v1.1.0
 *
 * 在庫管理アプリからの変更（追加・数量変更・編集・削除）を受け取り、
 *   「在庫一覧」シート … アプリの在庫と同じ内容（IDで照合して更新）
 *   「更新履歴」シート … 変更を1行ずつ追記して蓄積
 * に書き込みます。ASINスキャナの「棚卸し」（スマホ）には、在庫一覧の商品と数量だけを返します。
 *
 * ■ 設定手順
 * 1. 新しいGoogleスプレッドシートを作る
 * 2. 拡張機能 → Apps Script を開き、このコードを全部貼り付けて保存
 * 3. デプロイ → 新しいデプロイ → 種類「ウェブアプリ」
 *      次のユーザーとして実行: 自分 / アクセスできるユーザー: 全員
 *    → 初回は承認画面が出るので許可する
 * 4. 表示されたウェブアプリURL（https://script.google.com/macros/s/…/exec）を
 *    在庫管理アプリの「スプシ連携」欄に貼り付けて保存
 *
 * コードを書き換えたときは「デプロイを管理 → 編集 → バージョン: 新バージョン」で更新すると
 * URLが変わりません。
 * スプレッドシートに紐づけずに作った場合は、初回アクセス時に「棚卸し・在庫管理」という
 * スプレッドシートを自動で作ります。
 */

var INV_GAS_VERSION = '1.1.0';
var STOCK_SHEET = '在庫一覧';
var LOG_SHEET = '更新履歴';

var STOCK_HEADER = ['ID', '商品名', 'ASIN', 'JAN', '購入日', '金額', '数量', '合計',
  '金額メモ', 'アプリ更新日時', 'スプシ反映日時', '端末'];
var LOG_HEADER = ['日時', '操作', 'ID', '商品名', 'ASIN', 'JAN', '購入日', '金額', '数量',
  '増減', '合計', '端末'];

// 列の表示形式（1始まりの列番号: 形式）
var STOCK_FORMATS = { 1: '@', 3: '@', 4: '@', 5: 'yyyy-mm-dd', 6: '#,##0', 7: '0', 8: '#,##0',
  10: 'yyyy-mm-dd hh:mm:ss', 11: 'yyyy-mm-dd hh:mm:ss' };
var LOG_FORMATS = { 1: 'yyyy-mm-dd hh:mm:ss', 3: '@', 5: '@', 6: '@', 7: 'yyyy-mm-dd', 8: '#,##0',
  9: '0', 10: '+0;-0;0', 11: '#,##0' };
// 書き戻し時に数式化を防ぐ文字列列（0始まり）
var STOCK_TEXT_COLS = [1, 2, 8, 11];

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || '';
  try {
    if (action === 'ping') {
      var ss = getBook_();
      var stock = ensureSheet_(ss, STOCK_SHEET, STOCK_HEADER, STOCK_FORMATS);
      ensureSheet_(ss, LOG_SHEET, LOG_HEADER, LOG_FORMATS);
      return json_({ ok: true, inventorySheet: true, version: INV_GAS_VERSION,
        sheetUrl: ss.getUrl(), rows: Math.max(0, stock.getLastRow() - 1) });
    }
    if (action === 'list') return json_(listStock_(getBook_()));
    return json_({ ok: false, error: '不明なaction: ' + action });
  } catch (err) {
    return json_({ ok: false, error: errText_(err) });
  }
}

// スマホの棚卸しで数と突き合わせるための一覧。購入日・金額・メモは返さない
function listStock_(ss) {
  var sh = ss.getSheetByName(STOCK_SHEET);
  var last = sh ? sh.getLastRow() : 0;
  var tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  var latest = '';
  var items = [];
  if (last > 1) {
    sh.getRange(2, 1, last - 1, STOCK_HEADER.length).getValues().forEach(function (r) {
      if (r[1] === '' && r[2] === '' && r[3] === '') return;
      items.push({ name: String(r[1]), asin: String(r[2]), jan: String(r[3]), quantity: toNum_(r[6]) || 0 });
      var at = r[10] instanceof Date ? Utilities.formatDate(r[10], tz, 'yyyy-MM-dd HH:mm:ss') : String(r[10] || '');
      if (at > latest) latest = at;
    });
  }
  return { ok: true, inventorySheet: true, version: INV_GAS_VERSION, items: items, updatedAt: latest };
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return json_({ ok: false, error: 'スプシが混み合っています。自動で再試行します。' });
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!body || body.action !== 'sync') return json_({ ok: false, error: '不明なaction' });
    var ss = getBook_();
    var result = applySync_(ss, body, new Date());
    result.ok = true;
    result.inventorySheet = true;
    result.version = INV_GAS_VERSION;
    result.sheetUrl = ss.getUrl();
    return json_(result);
  } catch (err) {
    return json_({ ok: false, error: errText_(err) });
  } finally {
    lock.releaseLock();
  }
}

// スプレッドシートに紐づいていればそれを、無ければ自動作成したものを使う
function getBook_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss) return ss;
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('SHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  ss = SpreadsheetApp.create('棚卸し・在庫管理');
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function ensureSheet_(ss, name, header, formats) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sh.setFrozenRows(1);
    var rows = Math.max(1, sh.getMaxRows() - 1);
    Object.keys(formats).forEach(function (col) {
      sh.getRange(2, Number(col), rows, 1).setNumberFormat(formats[col]);
    });
  }
  return sh;
}

// 書き込み先の行が足りなければ増やし、増やした行にも列の表示形式を付ける
function ensureRows_(sh, lastRowNeeded, formats) {
  var max = sh.getMaxRows();
  if (lastRowNeeded <= max) return;
  var add = lastRowNeeded - max;
  sh.insertRowsAfter(max, add);
  Object.keys(formats).forEach(function (col) {
    sh.getRange(max + 1, Number(col), add, 1).setNumberFormat(formats[col]);
  });
}

function applySync_(ss, body, now) {
  var stock = ensureSheet_(ss, STOCK_SHEET, STOCK_HEADER, STOCK_FORMATS);
  var log = ensureSheet_(ss, LOG_SHEET, LOG_HEADER, LOG_FORMATS);
  var tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  var nowStr = Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm:ss');
  var device = cleanText_(body.device).slice(0, 40);
  var upserts = Array.isArray(body.upserts) ? body.upserts : [];
  var deletes = Array.isArray(body.deletes) ? body.deletes : [];
  var cols = STOCK_HEADER.length;

  var last = stock.getLastRow();
  var data = last > 1 ? stock.getRange(2, 1, last - 1, cols).getValues() : [];
  var rowOf = {};   // id -> data配列の添字
  data.forEach(function (r, i) {
    var id = String(r[0]);
    if (id && rowOf[id] == null) rowOf[id] = i;
  });

  var appendRows = [], logRows = [], updated = 0, added = 0, deleted = 0, changed = false;
  var addedIds = {};

  upserts.forEach(function (u) {
    var id = cleanId_(u && u.id);
    if (!id) return;
    var values = stockRow_(u, id, nowStr, device, tz);
    var prevQty = toNum_(u.prevQuantity);
    var qty = toNum_(u.quantity) || 0;
    var current = rowOf[id] == null ? null : data[rowOf[id]];
    if (current) {
      // 送り直し（応答を受け取る前にタブを閉じた・全件を送り直す等）でも増減を二重に
      // 記録しないよう、スプシの今の数量と比べる。内容が同じなら履歴には書かない
      prevQty = toNum_(current[6]) || 0;
      var same = sameStock_(current, values, tz);
      data[rowOf[id]] = values;
      changed = true;
      updated++;
      if (same) return;
    } else if (addedIds[id] != null) {
      appendRows[addedIds[id]] = values;
    } else {
      addedIds[id] = appendRows.length;
      appendRows.push(values);
      added++;
    }
    logRows.push(logRow_(nowStr, prevQty == null ? '追加' : '更新', u, id,
      prevQty == null ? qty : qty - prevQty, device));
  });

  // 既存行の更新は、A〜L列だけをまとめて書き戻す（M列以降の手書きメモは動かさない）
  if (changed) {
    var safe = data.map(function (r) {
      return r.map(function (v, c) { return STOCK_TEXT_COLS.indexOf(c) >= 0 ? safeText_(v) : v; });
    });
    stock.getRange(2, 1, safe.length, cols).setValues(safe);
  }
  if (appendRows.length) {
    var start = stock.getLastRow() + 1;
    ensureRows_(stock, start + appendRows.length - 1, STOCK_FORMATS);
    stock.getRange(start, 1, appendRows.length, cols).setValues(appendRows);
  }

  // 削除は既存行だけ。下の行から、連続した行はまとめて消す
  var delRows = [];
  deletes.forEach(function (d) {
    var id = cleanId_(d && d.id);
    if (!id) return;
    if (rowOf[id] == null) return;   // 送り直しで既に消えている行は、履歴にも二重に書かない
    delRows.push(rowOf[id] + 2);
    var qty = toNum_(d.quantity) || 0;
    logRows.push(logRow_(nowStr, '削除', d, id, -qty, device));
    deleted++;
  });
  delRows.sort(function (a, b) { return b - a; });
  for (var i = 0; i < delRows.length;) {
    var top = delRows[i], count = 1;
    while (i + count < delRows.length && delRows[i + count] === top - count) count++;
    stock.deleteRows(top - count + 1, count);
    i += count;
  }

  if (logRows.length) {
    var logStart = log.getLastRow() + 1;
    ensureRows_(log, logStart + logRows.length - 1, LOG_FORMATS);
    log.getRange(logStart, 1, logRows.length, LOG_HEADER.length).setValues(logRows);
  }

  return { added: added, updated: updated, deleted: deleted,
    total: Math.max(0, stock.getLastRow() - 1), logged: logRows.length };
}

// 商品名〜数量・金額メモが同じか（合計・日時・端末は比べない）。
// シートから読んだ値は、購入日が Date、先頭の ' が外れた文字列になっている
function sameStock_(a, b, tz) {
  var text = function (v) {
    return v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd')
      : String(v == null ? '' : v).replace(/^'/, '');
  };
  return [1, 2, 3, 4, 5, 6, 8].every(function (c) { return text(a[c]) === text(b[c]); });
}

function stockRow_(u, id, nowStr, device, tz) {
  var price = toNum_(u.unitPrice);
  var qty = toNum_(u.quantity) || 0;
  var appUpdated = '';
  if (u.updatedAt) {
    var d = new Date(u.updatedAt);
    if (!isNaN(d.getTime())) appUpdated = Utilities.formatDate(d, tz, 'yyyy-MM-dd HH:mm:ss');
  }
  return [
    id,
    safeText_(u.name),
    safeText_(String(u.asin || '').toUpperCase().replace(/[^A-Z0-9]/g, '')),
    cleanDigits_(u.jan),
    cleanDate_(u.purchaseDate),
    price == null ? '' : price,
    qty,
    price == null ? '' : price * qty,
    safeText_(u.priceNote),
    appUpdated,
    nowStr,
    safeText_(device),
  ];
}

function logRow_(nowStr, op, u, id, delta, device) {
  var price = toNum_(u.unitPrice);
  var qty = toNum_(u.quantity) || 0;
  return [
    nowStr,
    op,
    id,
    safeText_(u.name),
    safeText_(String(u.asin || '').toUpperCase().replace(/[^A-Z0-9]/g, '')),
    cleanDigits_(u.jan),
    cleanDate_(u.purchaseDate),
    price == null ? '' : price,
    op === '削除' ? 0 : qty,
    delta,
    price == null || op === '削除' ? '' : price * qty,
    safeText_(device),
  ];
}

function cleanId_(v) {
  var s = String(v == null ? '' : v).trim();
  return /^\d{1,20}$/.test(s) ? s : '';
}

function cleanDigits_(v) {
  var s = String(v == null ? '' : v).trim();
  return /^\d{1,20}$/.test(s) ? s : '';
}

function cleanDate_(v) {
  var s = String(v == null ? '' : v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function cleanText_(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
}

// 文字列が数式として解釈されないよう、先頭の = + - @ は ' を付けて文字として書く
function safeText_(v) {
  if (v == null) return '';
  if (typeof v !== 'string') return v;
  var s = cleanText_(v).slice(0, 500);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function toNum_(v) {
  if (v === '' || v == null) return null;
  var n = Number(v);
  return isFinite(n) ? n : null;
}

function errText_(err) {
  return String((err && err.message) || err || 'エラー');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { doGet: doGet, doPost: doPost, applySync_: applySync_, safeText_: safeText_,
    STOCK_HEADER: STOCK_HEADER, LOG_HEADER: LOG_HEADER };
}
