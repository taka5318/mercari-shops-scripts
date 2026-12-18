// ==UserScript==
// @name         ラクスパ セラーID自動入力
// @namespace    shimizu.rakuspa
// @version      1.0.0
// @description  ラクスパ一括リサーチの入力表（商品一覧サイトURL or セラーID）に、セラーID・ページ範囲・エクスポートファイル名を自動入力する。ラクスパ拡張機能自体は改変しない（入力欄への入力のみ）。
// @match        *://toolsoflogistics.wixsite.com/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/rakuspa-seller-filler.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/rakuspa-seller-filler.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  var SIGNATURE = '商品一覧サイトURL or セラーID';
  var PANEL_ID = 'rsp-seller-filler-panel';

  // 今回のセラーリサーチ上位10件（2026-12-18抽出）。書き換えて再利用可。
  var PRESET = [
    ['A2L4W4N089EFYP', 'シューズナッツ'],
    ['A2J2B3YH0EVC8H', 'シューズ侍'],
    ['A1WAPWDZ79ATMY', 'lalala store 本店'],
    ['A1AUWJRSW5U0OY', 'TIM OFFICIAL STORE'],
    ['A30TEFZTKW6PBP', 'SKSスポーツ用品専門店'],
    ['A1HCDF310RF68W', 'FTNストア'],
    ['A16JRRN064BWTL', 'バーチャルリアリティ'],
    ['A3LB145DXH8SY', 'Nallys shop'],
    ['A63QMX5H04EIA', 'エスポワール埼玉'],
    ['A2CHEN0GQJM48Y', '高木堂']
  ];

  function today() {
    var d = new Date();
    var p = function (n) { return ('0' + n).slice(-2); };
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }

  function setValue(el, value) {
    var proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    ['input', 'change', 'keyup', 'blur'].forEach(function (type) {
      el.dispatchEvent(new Event(type, { bubbles: true }));
    });
  }

  // 入力表のデータ行（セラーID欄を持つ行）を返す
  function findFormRows() {
    var tables = Array.prototype.slice.call(document.querySelectorAll('table'));
    var table = null;
    for (var i = 0; i < tables.length; i++) {
      if (tables[i].textContent.indexOf(SIGNATURE) !== -1) { table = tables[i]; break; }
    }
    if (!table) return [];
    return Array.prototype.slice.call(table.querySelectorAll('tr')).filter(function (tr) {
      return tr.querySelector('input[type="text"], input:not([type])');
    });
  }

  function rowInputs(tr) {
    return Array.prototype.slice.call(tr.querySelectorAll('input')).filter(function (el) {
      var t = (el.type || 'text').toLowerCase();
      return t === 'text' || t === 'number' || t === '';
    });
  }

  // sellers: [[id, name], ...], pages: 1セラーあたりのページ数
  function fill(sellers, pages, say) {
    var rows = findFormRows();
    if (!rows.length) { say('入力表が見つかりません。入力画面を開いてから押してください。'); return 0; }
    var n = Math.min(rows.length, sellers.length);
    var filled = 0;
    for (var i = 0; i < n; i++) {
      var inputs = rowInputs(rows[i]);
      if (inputs.length < 4) continue;
      // 並び: [セラーID, ページFrom, ページTo, エクスポートファイル名, (メモ)]
      setValue(inputs[0], sellers[i][0]);
      setValue(inputs[1], '1');
      setValue(inputs[2], String(pages));
      setValue(inputs[3], 'セラーリサーチ ' + today() + ' ' + sellers[i][1]);
      if (inputs[0].value === sellers[i][0]) filled++;
    }
    say(filled + '行に入力しました（各1〜' + pages + 'ページ、合計' + (filled * pages) + 'ページ）' +
        (sellers.length > rows.length ? '\n※入力行が' + rows.length + '行しかないため、' + (sellers.length - rows.length) + '件は入っていません。' : '') +
        '\n内容を確認してから「実行」を押してください。');
    return filled;
  }

  function clickExecute(say) {
    var btns = Array.prototype.slice.call(document.querySelectorAll('button, input[type="button"], input[type="submit"]'));
    var target = null;
    for (var i = 0; i < btns.length; i++) {
      var label = (btns[i].textContent || btns[i].value || '').trim();
      if (label === '実行') { target = btns[i]; break; }
    }
    if (!target) { say('「実行」ボタンが見つかりませんでした。手動で押してください。'); return; }
    target.click();
    say('「実行」を押しました。進捗を確認してください。');
  }

  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return;
    var panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.style.cssText = [
      'position:fixed', 'top:10px', 'right:10px', 'z-index:2147483647',
      'background:#fff', 'color:#111', 'border:2px solid #1a73e8', 'border-radius:8px',
      'padding:10px', 'font-size:13px', 'width:300px',
      'box-shadow:0 4px 12px rgba(0,0,0,.35)', 'font-family:sans-serif'
    ].join(';');

    var title = document.createElement('div');
    title.textContent = 'セラーID自動入力';
    title.style.cssText = 'font-weight:bold;margin-bottom:6px';
    panel.appendChild(title);

    var note = document.createElement('div');
    note.textContent = '1行に「セラーID 名前」（名前は省略可）。最大10行。';
    note.style.cssText = 'color:#555;margin-bottom:4px';
    panel.appendChild(note);

    var area = document.createElement('textarea');
    area.rows = 6;
    area.style.cssText = 'width:100%;box-sizing:border-box';
    area.value = PRESET.map(function (s) { return s[0] + ' ' + s[1]; }).join('\n');
    panel.appendChild(area);

    var pageRow = document.createElement('div');
    pageRow.style.cssText = 'margin:6px 0';
    pageRow.appendChild(document.createTextNode('1セラーあたり '));
    var pagesInput = document.createElement('input');
    pagesInput.type = 'number';
    pagesInput.value = '60';
    pagesInput.min = '1';
    pagesInput.max = '600';
    pagesInput.style.cssText = 'width:60px';
    pageRow.appendChild(pagesInput);
    pageRow.appendChild(document.createTextNode(' ページまで（合計600まで）'));
    panel.appendChild(pageRow);

    var status = document.createElement('div');
    status.style.cssText = 'white-space:pre-wrap;color:#333;margin-top:6px';
    var say = function (msg) { status.textContent = msg; };

    function parseSellers() {
      return area.value.split('\n').map(function (line) {
        var m = line.trim().match(/^([A-Za-z0-9_-]{5,40})(?:[\s,\t]+(.+))?$/);
        return m ? [m[1], (m[2] || m[1]).trim()] : null;
      }).filter(Boolean);
    }

    function doFill() {
      var sellers = parseSellers();
      if (!sellers.length) { say('セラーIDが読み取れませんでした。'); return 0; }
      var pages = parseInt(pagesInput.value, 10) || 60;
      // 合計600ページ上限に収める
      var cap = Math.floor(600 / Math.min(sellers.length, 10));
      if (pages > cap) { pages = cap; pagesInput.value = String(cap); }
      return fill(sellers, pages, say);
    }

    var btnFill = document.createElement('button');
    btnFill.textContent = '入力する';
    btnFill.style.cssText = 'background:#1a73e8;color:#fff;border:none;border-radius:6px;padding:8px 14px;font-weight:bold;cursor:pointer;margin-right:6px';
    btnFill.addEventListener('click', doFill);
    panel.appendChild(btnFill);

    var btnExec = document.createElement('button');
    btnExec.textContent = '入力して実行';
    btnExec.style.cssText = 'background:#d93025;color:#fff;border:none;border-radius:6px;padding:8px 14px;font-weight:bold;cursor:pointer';
    btnExec.addEventListener('click', function () {
      if (doFill() > 0) setTimeout(function () { clickExecute(say); }, 600);
    });
    panel.appendChild(btnExec);

    panel.appendChild(status);
    document.body.appendChild(panel);
  }

  // 入力表（オーバーレイ）が後から出てくるので監視する
  function check() {
    if (document.body && document.body.textContent.indexOf(SIGNATURE) !== -1 &&
        findFormRows().length > 0) {
      buildPanel();
    }
  }
  check();
  var observer = new MutationObserver(function () { check(); });
  if (document.body) observer.observe(document.body, { childList: true, subtree: true });
  setInterval(check, 2000);
})();
