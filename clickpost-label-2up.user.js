// ==UserScript==
// @name         クリックポスト ラベル A4上部2枚印刷
// @namespace    taka5318.clickpost
// @version      1.1.0
// @description  クリックポストのラベル画面に「A4上部に2枚印刷」ボタンを追加します。左右に別々のラベルを選んで印刷できます。ダウンロード不要です。
// @match        https://clickpost.jp/labels/label/*
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/clickpost-label-2up.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/clickpost-label-2up.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(function () {
  'use strict';
  const CURRENT = '1.1.0';
  const PRINT_LABEL = 'A4上部に2枚印刷 v' + CURRENT;
  const UPDATE_URL = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/clickpost-label-2up.user.js';
  const KEY = { left: 'cp2up.left', right: 'cp2up.right' };
  const SIDE_JA = { left: '左', right: '右' };

  // 現在のラベル番号（URL /labels/label/<番号>）
  const m0 = location.pathname.match(/\/labels\/label\/([^/?#]+)/);
  const currentId = m0 ? decodeURIComponent(m0[1]) : null;
  const labelUrl = (id) => 'https://clickpost.jp/labels/label/' + encodeURIComponent(id);

  const getSet = (side) => { try { return localStorage.getItem(KEY[side]) || null; } catch (_) { return null; } };
  const putSet = (side, id) => {
    try { id ? localStorage.setItem(KEY[side], id) : localStorage.removeItem(KEY[side]); }
    catch (e) { alert('保存に失敗しました: ' + e.message); }
    refresh();
  };
  const short = (id) => (id.length > 8 ? '…' + id.slice(-6) : id);

  // ---------- UI ----------
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:999999;display:flex;flex-direction:column;align-items:flex-end;gap:8px;font-family:sans-serif';
  const mkBtn = (text, css) => { const b = document.createElement('button'); b.textContent = text; b.style.cssText = css; return b; };
  const subCss = 'background:#fff;color:#c62828;border:2px solid #c62828;border-radius:10px;padding:8px 14px;font-size:14px;font-weight:700;cursor:pointer';
  const clrCss = 'background:#fff;color:#666;border:1px solid #999;border-radius:6px;padding:2px 8px;font-size:12px;cursor:pointer;margin-left:4px';

  const ubtn = mkBtn('更新確認', subCss);

  // 左右の状態表示＋クリア
  const status = document.createElement('div');
  status.style.cssText = 'background:#fff;border:1px solid #c62828;border-radius:8px;padding:6px 10px;font-size:13px;color:#222;box-shadow:0 2px 8px rgba(0,0,0,.2);display:flex;flex-direction:column;gap:4px';
  const line = {};
  const txt = {};
  for (const side of ['left', 'right']) {
    line[side] = document.createElement('div');
    line[side].style.cssText = 'display:flex;align-items:center;justify-content:flex-end';
    txt[side] = document.createElement('span');
    const clr = mkBtn('クリア', clrCss);
    clr.title = SIDE_JA[side] + 'のセットを解除';
    clr.onclick = () => putSet(side, null);
    line[side].append(txt[side], clr);
    status.appendChild(line[side]);
  }
  const setRow = document.createElement('div');
  setRow.style.cssText = 'display:flex;gap:8px';
  const lbtn = mkBtn('左にセット', subCss);
  const rbtn = mkBtn('右にセット', subCss);
  lbtn.onclick = () => setSide('left');
  rbtn.onclick = () => setSide('right');
  setRow.append(lbtn, rbtn);

  const btn = mkBtn(PRINT_LABEL, 'background:#c62828;color:#fff;border:0;border-radius:10px;padding:14px 20px;font-size:16px;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer');
  btn.onclick = print2up;

  box.append(ubtn, status, setRow, btn);
  document.body.appendChild(box);

  function setSide(side) {
    if (!currentId) { alert('この画面のURLからラベル番号を取得できませんでした。'); return; }
    putSet(side, currentId);
  }

  function refresh() {
    for (const side of ['left', 'right']) {
      const id = getSet(side);
      if (id) {
        txt[side].textContent = SIDE_JA[side] + ': ' + short(id) + (id === currentId ? '（この画面）' : '');
        txt[side].title = id;
        txt[side].style.color = '#222';
      } else {
        txt[side].textContent = SIDE_JA[side] + ': 未セット（この画面で補う）';
        txt[side].title = '';
        txt[side].style.color = '#888';
      }
      line[side].lastChild.style.visibility = id ? 'visible' : 'hidden';
    }
  }
  refresh();
  // 別タブでセットした場合も表示を更新
  window.addEventListener('storage', (e) => { if (e.key === KEY.left || e.key === KEY.right) refresh(); });

  // ---------- 更新確認 ----------
  ubtn.onclick = async () => {
    ubtn.disabled = true; ubtn.textContent = '確認中…';
    try {
      const text = await (await fetch(UPDATE_URL + '?t=' + Date.now())).text();
      const m = text.match(/@version\s+([0-9.]+)/);
      const latest = m ? m[1] : null;
      if (latest && latest !== CURRENT) {
        if (confirm('新しいバージョン v' + latest + ' があります（現在 v' + CURRENT + '）。更新画面を開きますか？')) {
          window.open(UPDATE_URL, '_blank');
        }
      } else {
        alert('最新版です（v' + CURRENT + '）');
      }
    } catch (e) {
      alert('更新確認に失敗しました: ' + e.message);
    } finally {
      ubtn.disabled = false; ubtn.textContent = '更新確認';
    }
  };

  // ---------- 印刷 ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function openPrintWindow(w, bodyHtml) {
    w.document.write(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<title>クリックポスト A4上部2枚</title><style>
@page{size:A4 portrait;margin:0}*{box-sizing:border-box}body{margin:0}
.sheet{width:210mm;height:297mm;overflow:hidden}
.row{display:flex;width:210mm;height:148.5mm}
.cell{width:105mm;height:148.5mm;display:flex;align-items:center;justify-content:center;overflow:hidden}
.cell img{width:100%;height:100%;object-fit:contain}
</style></head><body><div class="sheet"><div class="row">${bodyHtml}</div></div>
<script>window.onload=()=>setTimeout(()=>window.print(),300)<\/script></body></html>`);
    w.document.close();
  }

  async function fetchPdf(id, sideJa) {
    const url = id ? labelUrl(id) : location.href;
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(sideJa + 'のラベル（' + (id || '現在の画面') + '）の取得に失敗しました: HTTP ' + res.status);
    const type = res.headers.get('content-type') || '';
    if (!type.includes('pdf')) throw new Error(sideJa + 'のラベル（' + (id || '現在の画面') + '）がPDFではありません（ログイン切れ・番号違いの可能性）');
    return res.arrayBuffer();
  }

  async function print2up() {
    btn.disabled = true; btn.textContent = '準備中…';
    // ポップアップブロック対策: await より前（クリック直後）に同期的にウィンドウを開く
    const pw = window.open('', '_blank');
    if (!pw) {
      alert('ポップアップがブロックされました。clickpost.jp のポップアップを許可してください。');
      btn.disabled = false; btn.textContent = PRINT_LABEL;
      return;
    }
    try {
      // 片方未セットなら現在のラベルで補う（両方未セットなら現在のラベル2枚）
      const leftId = getSet('left') || currentId;
      const rightId = getSet('right') || currentId;
      const onlyCurrent = leftId === currentId && rightId === currentId;

      // 1) 現在のラベルだけを使う場合で、画面内にラベル画像があればそれを使う
      if (onlyCurrent) {
        const imgs = [...document.images].filter(i => i.naturalWidth > 300 && i.naturalHeight > 300);
        if (imgs.length) {
          const img = imgs.sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight)[0];
          openPrintWindow(pw, `<div class="cell"><img src="${img.src}"></div><div class="cell"><img src="${img.src}"></div>`);
          return;
        }
      }

      // 2) PDFラベル: 左右それぞれ取得（同じ番号なら1回だけ取得）
      const leftBuf = await fetchPdf(leftId, '左');
      const rightBuf = rightId === leftId ? leftBuf : await fetchPdf(rightId, '右');
      const info = '左: ' + (leftId || '現在の画面') + ' ／ 右: ' + (rightId || '現在の画面');

      const w = pw;
      w.document.write(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>クリックポスト A4上部2枚</title>
<style>@page{size:A4 portrait;margin:0}*{box-sizing:border-box}body{margin:0;font-family:sans-serif}
.sheet{width:210mm;height:297mm;overflow:hidden}.row{display:flex;width:210mm;height:148.5mm}
.cell{width:105mm;height:148.5mm;display:flex;align-items:center;justify-content:center;overflow:hidden}
.cell img{width:100%;height:100%;object-fit:contain}#msg{padding:20px}
#info{position:fixed;right:8px;bottom:8px;background:#fff3;padding:4px 8px;font-size:12px;color:#555}
@media print{#info{display:none}}</style>
<script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js"><\/script></head>
<body><div id="msg">ラベルを読み込んでいます…</div><div id="info">${esc(info)}</div><div class="sheet"><div class="row" id="row"></div></div>
<script>
if(typeof pdfjsLib!=='undefined'){
pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
async function crop(buf){
  const pdf=await pdfjsLib.getDocument({data:new Uint8Array(buf),cMapUrl:'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/',cMapPacked:true,standardFontDataUrl:'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/standard_fonts/'}).promise;
  const page=await pdf.getPage(1);
  const vp=page.getViewport({scale:3});
  const c=document.createElement('canvas');c.width=vp.width;c.height=vp.height;
  await page.render({canvasContext:c.getContext('2d'),viewport:vp}).promise;
  // ラベルはA4左上（横半分・縦半分）にある前提で切り取る
  const k=document.createElement('canvas');k.width=c.width/2;k.height=c.height/2;
  k.getContext('2d').drawImage(c,0,0,k.width,k.height,0,0,k.width,k.height);
  return k.toDataURL('image/png');
}
window.render=async function render(leftBuf,rightBuf){
  const l=await crop(leftBuf);
  const r=rightBuf===leftBuf?l:await crop(rightBuf);
  document.getElementById('msg').remove();
  document.getElementById('row').innerHTML='<div class="cell"><img src="'+l+'"></div><div class="cell"><img src="'+r+'"></div>';
  setTimeout(()=>window.print(),400);
};
}
<\/script></body></html>`);
      w.document.close();
      // PDFデータを新ウィンドウへ渡す（読み込み完了を待つ）
      const showErr = (m) => { w.document.body.innerHTML = '<p style="padding:20px">' + esc(m) + '</p>'; };
      const timer = setInterval(() => {
        if (w.render) {
          clearInterval(timer);
          w.render(leftBuf, rightBuf).catch(err => showErr('描画に失敗しました: ' + String((err && err.message) || err)));
        }
      }, 200);
      setTimeout(() => {
        clearInterval(timer);
        if (!w.render) showErr('pdf.js の読み込みに失敗しました（CDN接続/ページのCSPを確認してください）。');
      }, 10000);
    } catch (e) {
      try { pw.close(); } catch (_) {}
      alert('2枚印刷の準備に失敗しました: ' + e.message + '\n画面のスクリーンショットを送ってください。');
    } finally {
      btn.disabled = false; btn.textContent = PRINT_LABEL;
    }
  }
})();
