// ==UserScript==
// @name         クリックポスト ラベル A4上部2枚印刷
// @namespace    taka5318.clickpost
// @version      1.0.3
// @description  クリックポストのラベル画面に「A4上部に2枚印刷」ボタンを追加します。ダウンロード不要です。
// @match        https://clickpost.jp/labels/label/*
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/clickpost-label-2up.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/clickpost-label-2up.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(function () {
  'use strict';
  const btn = document.createElement('button');
  btn.textContent = 'A4上部に2枚印刷 v1.0.3';
  btn.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:999999;background:#c62828;color:#fff;border:0;border-radius:10px;padding:14px 20px;font-size:16px;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer';
  btn.onclick = print2up;
  document.body.appendChild(btn);

  const UPDATE_URL = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/clickpost-label-2up.user.js';
  const CURRENT = '1.0.3';
  const ubtn = document.createElement('button');
  ubtn.textContent = '更新確認';
  ubtn.style.cssText = 'position:fixed;right:16px;bottom:76px;z-index:999999;background:#fff;color:#c62828;border:2px solid #c62828;border-radius:10px;padding:8px 14px;font-size:14px;font-weight:700;cursor:pointer';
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
  document.body.appendChild(ubtn);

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

  async function print2up() {
    btn.disabled = true; btn.textContent = '準備中…';
    // ポップアップブロック対策: await より前（クリック直後）に同期的にウィンドウを開く
    const pw = window.open('', '_blank');
    if (!pw) {
      alert('ポップアップがブロックされました。clickpost.jp のポップアップを許可してください。');
      btn.disabled = false; btn.textContent = 'A4上部に2枚印刷 v1.0.3';
      return;
    }
    try {
      // 1) 画面内のラベル画像を探す（最大の画像）
      const imgs = [...document.images].filter(i => i.naturalWidth > 300 && i.naturalHeight > 300);
      if (imgs.length) {
        const img = imgs.sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight)[0];
        openPrintWindow(pw, `<div class="cell"><img src="${img.src}"></div><div class="cell"><img src="${img.src}"></div>`);
        return;
      }
      // 2) PDFラベルの場合: 同じURLを取得して1ページ目左上（ラベル部分）を切り取り2枚並べる
      const res = await fetch(location.href, { credentials: 'include' });
      const type = res.headers.get('content-type') || '';
      if (!type.includes('pdf')) throw new Error('ラベル画像/PDFが見つかりませんでした');
      const buf = await res.arrayBuffer();
      const w = pw;
      w.document.write(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>クリックポスト A4上部2枚</title>
<style>@page{size:A4 portrait;margin:0}*{box-sizing:border-box}body{margin:0;font-family:sans-serif}
.sheet{width:210mm;height:297mm;overflow:hidden}.row{display:flex;width:210mm;height:148.5mm}
.cell{width:105mm;height:148.5mm;display:flex;align-items:center;justify-content:center;overflow:hidden}
.cell img{width:100%;height:100%;object-fit:contain}#msg{padding:20px}</style>
<script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js"><\/script></head>
<body><div id="msg">ラベルを読み込んでいます…</div><div class="sheet"><div class="row" id="row"></div></div>
<script>
if(typeof pdfjsLib!=='undefined'){
pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
window.render=async function render(buf){
  const pdf=await pdfjsLib.getDocument({data:new Uint8Array(buf),cMapUrl:'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/',cMapPacked:true,standardFontDataUrl:'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/standard_fonts/'}).promise;
  const page=await pdf.getPage(1);
  const vp=page.getViewport({scale:3});
  const c=document.createElement('canvas');c.width=vp.width;c.height=vp.height;
  await page.render({canvasContext:c.getContext('2d'),viewport:vp}).promise;
  // ラベルはA4左上（横半分・縦半分）にある前提で切り取る
  const crop=document.createElement('canvas');crop.width=c.width/2;crop.height=c.height/2;
  crop.getContext('2d').drawImage(c,0,0,crop.width,crop.height,0,0,crop.width,crop.height);
  const url=crop.toDataURL('image/png');
  document.getElementById('msg').remove();
  document.getElementById('row').innerHTML='<div class="cell"><img src="'+url+'"></div><div class="cell"><img src="'+url+'"></div>';
  setTimeout(()=>window.print(),400);
};
}
<\/script></body></html>`);
      w.document.close();
      // PDFデータを新ウィンドウへ渡す（読み込み完了を待つ）
      const showErr = (m) => { w.document.body.innerHTML = '<p style="padding:20px">' + m + '</p>'; };
      const timer = setInterval(() => {
        if (w.render) {
          clearInterval(timer);
          w.render(buf).catch(err => showErr('描画に失敗しました: ' + String((err && err.message) || err)));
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
      btn.disabled = false; btn.textContent = 'A4上部に2枚印刷 v1.0.3';
    }
  }
})();
