// ==UserScript==
// @name         メルカリShops｜らくらく集荷・40面ラベル
// @namespace    fc-buppan/shops-rakuraku-pickup
// @version      1.4.0
// @description  注文一覧の全ページかららくらく便の発送待ちを抽出。公式画面で1件ずつ手続きした後、集荷の送り状番号やセブン‐イレブンの配送用バーコードを、商品・ニックネームと一緒に貯めて、A4 40面にまとめて印刷。自動確定・外部送信なし。
// @match        https://mercari-shops.com/seller/shops/*
// @grant        GM.getTab
// @grant        GM.saveTab
// @grant        GM.getValue
// @grant        GM.setValue
// @noframes
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-rakuraku-pickup-label.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari-rakuraku-pickup-label.user.js
// ==/UserScript==

(() => {
  'use strict';
  // 通常のヤマト集荷・営業所持込・クリックポスト・発送待ちまとめとは別の補助。
  // 読み取るのは表示された注文表と取引画面の項目だけ。通信APIや発送・申込ボタンの自動操作なし。
  const VERSION = '1.4.0';
  const KEY = 'rakurakuPickupTabV1', TTL = 3 * 60 * 60 * 1000, CAP = 150;
  const ORIGIN = 'https://mercari-shops.com';
  const oneLine = s => String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\s]+/g, ' ').trim();
  const norm = s => oneLine(s).normalize('NFKC').replace(/\s/g, '');
  const disp = s => String(s).replace(/^(\d{4})(\d{4})(\d{4})$/, '$1-$2-$3');
  const delay = ms => new Promise(ok => setTimeout(ok, ms));
  const unique = a => Array.from(new Set(a));
  function getRoute(url) {
    try {
      const u = new URL(url, ORIGIN);
      const m = u.pathname.match(/^\/seller\/shops\/([A-Za-z0-9_-]+)\/orders(?:\/((?:order_[A-Za-z0-9_-]+|[A-Za-z0-9]{22}))(?:\/shippings\/([A-Za-z0-9_-]+))?)?\/?$/);
      if (u.origin !== ORIGIN || u.username || u.password || !m) return null;
      return {shop:m[1], order:m[2] ? 'order_'+m[2].replace(/^order_/,'') : '', shipping:m[3] || '', path:u.pathname};
    } catch { return null; }
  }
  function scope(url) {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(?:after|before|cursor|page|pageNumber|pageToken|startCursor|endCursor|offset)$/i.test(key)) u.searchParams.delete(key);
    }
    // 公式SPAは同じ一覧への遷移で、経路と同値のshopIdを後から追加することがある。
    const r=getRoute(u.href), shops=u.searchParams.getAll('shopId');
    if (r && shops.length===1 && shops[0]===r.shop) u.searchParams.delete('shopId');
    u.searchParams.sort();
    return u.origin + u.pathname + u.search;
  }
  function eligible(status, method, stage) {
    const a = norm(status), m = norm(method), b = norm(stage);
    if (a !== '発送待ち') return {why: /支払|入金/.test(a) ? '支払い待ち' : '発送待ち以外・状態不明'};
    if (/ネコポス/.test(m)) return {why:'ネコポス'};
    if (!/^らくらくメルカリ便(?:(?:\(?匿名配送\)?|\(?宅急便(?:コンパクト)?\)?|[・:]))*$/.test(m)) return {why:'別配送・混在・不明'};
    if (/^(?:配送手続き待ち|発送手続き待ち|配送手続き前|未手続き|未発送|発送前)$/.test(b)) return {mode:'new'};
    if (/^(?:配送手続き中|発送手続き中|集荷依頼済み?|集荷申込済み?|集荷待ち|集荷予定)$/.test(b)) return {mode:'check'};
    return {why:'発送済み・一部発送・状態不明'};
  }
  function rawNo(value) {
    const n = String(value).normalize('NFKC').trim();
    if (!/^(?:\d{12}|\d{4}(?:[-‐‑−ー ]\d{4}){2})$/.test(n)) return '';
    const d = n.replace(/\D/g,'');
    return /^(\d)\1{11}$/.test(d) ? '' : d;
  }
  const NO_LABEL = /^(?:(?:ヤマト運輸|ヤマト|お問い合(?:わ)?せ)?(?:の)?送り状番号|伝票番号[（(]送り状番号[）)])[:：]?\s*$/;
  function labelledNo(text) {
    const s = oneLine(text).normalize('NFKC');
    const hit = s.match(/^(.{5,24}?)\s*[:：]?\s*(\d[\d‐‑−ー -]*)$/);
    return hit && NO_LABEL.test(norm(hit[1])) ? rawNo(hit[2]) : '';
  }
  const mayPrint = s => {
    const t = oneLine(s);
    return !!t && !/^(?:[-―ー…]+|(?:合計)?数量[:：]?\s*\d+|未取得|要確認|未設定|匿名配送|非表示|注文商品|商品名|購入者|ニックネーム|氏名|不明)$/.test(t)
      && !/(?:〒\s*\d|https?:\/\/|[\w.+-]+@[\w.-]+\.|(?:^|\D)0\d{1,4}[-ー ]\d{1,4}[-ー ]\d{4}(?:$|\D)|[.…]{2,}$|…$)/.test(t);
  };
  function productMeta(text) {
    const parts=norm(text).split('/');
    return parts.every(s=>/^(?:\((?:商品点数|商品数|合計数量|数量):?\d{1,5}(?:個|点|件)?\)|(?:商品点数|商品数|合計数量|数量):?\d{1,5}(?:個|点|件)?)$/.test(s));
  }
  const productText = s => mayPrint(s) && !productMeta(s) &&
    !/^(?:商品画像|画像|画像を表示|詳細|商品一覧|商品点数|商品数|合計数量|数量|注文内容)$/.test(norm(s));
  function cleanNick(text) {
    const lines = String(text).split(/\r?\n/).map(oneLine).filter(Boolean);
    if (lines.length !== 1 || lines[0].length > 48 || /[（(].*[）)]|氏名|購入者名|^[\-—]+$/.test(lines[0])) return '';
    return mayPrint(lines[0]) ? lines[0] : '';
  }
  function shorten(t) {
    return oneLine(t).replace(/^(?:【(?:新品・?未開封(?:[／/・]宅急便コンパクト(?:配送)?)?|宅急便コンパクト(?:配送)?)】\s*)+/, '')
      .replace(/^(?:Mellojoy|メロジョイ)\s*/i,'').trim() || oneLine(t);
  }
  function itemData(text, hints = []) {
    const lines = String(text).split(/\r?\n/).map(oneLine).filter(Boolean);
    const total = lines.join(' ').normalize('NFKC').match(/合計数量\s*:\s*(\d{1,5})(?!\d)/);
    const qty = total ? Number(total[1]) : 0;
    let names = lines.map(t => t.replace(/(?:[\s　]+)?[¥￥][\d,]+(?:\s*[(（]?税込[)）]?)?(?:\s*[×x]\s*\d+)?\s*$/,'').replace(/^[\d,]+\s*円(?:\s*[×x]\s*\d+)?$/,'').replace(/\s*(?:合計)?数量\s*[:：]\s*[\d０-９]+\s*(?:個|点)?\s*$/, '').trim())
       .filter(t => productText(t) && !/^(?:[¥￥]|[×x]?\s*[\d,]+\s*(?:円|点|個|件)?$|数量|合計|商品画像|注文内容|商品管理コード|管理番号|他\s*\d+\s*点|ほか\s*\d+|内訳|詳細を見る)/.test(t));
    const safeHints = unique(hints.map(oneLine).filter(productText));
    if (!names.length) {
      if (safeHints.length) names = safeHints;
    }
    const items = unique(names.map(shorten));
    const product = items.filter(productText).join(' ／ ');
    const multi = qty > 1 || items.length > 1 || /ほか|他\s*\d+|[×x]\s*[2-9]/.test(lines.join(' '));
    return {product: product.length <= 192 ? product : '', qty, multi};
  }
  function readState(shop, state, now=Date.now()) {
    if (!state || state.shop !== shop || !Array.isArray(state.rows) ||
        !(now >= state.at && now - state.at < TTL)) return null;
    if (!state.rows.every(r=>{const p=getRoute(r.path);return p && p.shop===shop && p.order===r.id && !p.shipping;})) return null;
    return state;
  }
  function grid(index,start=1) {
    if (!Number.isInteger(start) || start<1 || start>40 || !Number.isInteger(index) || index<0) throw Error('開始位置は1〜40の整数です');
    const pos = index + start - 1;
    return {page:Math.floor(pos/40), col:pos%4, row:Math.floor(pos%40/4)};
  }
  // ---- セブン‐イレブンの配送用バーコード（Code 128） ----
  // 公式の画像は番号2行が一緒に焼き込まれ、そのまま縮めると線が細くなる。線の並びだけを読み取り、検査数字が合ったものを描き直す。
  const CODE128=('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 '+
    '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 '+
    '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 '+
    '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 '+
    '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 '+
    '114131 311141 411131 211412 211214 211232').split(' ');
  // 黒・白の幅（px）の並び → {code:中の数字, bars:線の並び(1〜4)}。読めない・検査数字が違う・数字以外が入るものは null。
  function decode128(widths) {
    if(widths.length<25 || (widths.length-7)%6) return null;
    const unit=widths.reduce((a,b)=>a+b,0)/((widths.length-7)/6*11+13);
    const n=widths.map(w=>Math.round(w/unit)), marks=[];
    if(unit<1 || n.some(w=>w<1 || w>4) || n.slice(-7).join('')!=='2331112') return null;
    for(let i=0;i<n.length-7;i+=6) marks.push(CODE128.indexOf(n.slice(i,i+6).join('')));
    const check=marks.pop(), start=marks[0];
    if(start<103 || marks.includes(-1) || marks.reduce((sum,v,i)=>sum+v*i,start)%103!==check) return null;
    let set='ABC'[start-103], code='';
    for(const v of marks.slice(1)) {
      if(set==='C' && v<100) code+=String(v).padStart(2,'0');
      else if(v===99) set='C';
      else if(v===100 && set!=='B') set='B';
      else if(v===101 && set!=='A') set='A';
      else if(set!=='C' && v>=16 && v<=25) code+=v-16;
      else return null;
    }
    return {code,bars:n.join('')};
  }
  // 画像の横線を何本も読み、3本以上が同じ結果になったものだけ使う。
  function scanBarcode({data,width,height}) {
    const votes=new Map();
    for(let k=1;k<60;k++) {
      const y=Math.floor(height*k/60), widths=[];
      let dark=false, run=0;
      for(let x=0;x<width;x++) {
        const i=(y*width+x)*4, a=data[i+3]/255;
        const ink=(data[i]*.3+data[i+1]*.59+data[i+2]*.11)*a+255*(1-a)<128;
        if(ink===dark) run++;
        else {if(dark || widths.length) widths.push(run);dark=ink;run=1;}
      }
      if(dark) widths.push(run);
      const hit=decode128(widths);
      if(!hit) continue;
      const vote=votes.get(hit.code)||{...hit,count:0};
      if(++vote.count>=3) return {code:vote.code,bars:vote.bars};
      votes.set(hit.code,vote);
    }
    return null;
  }
  const splitCode = code => code.replace(/(.{4})(?=.)/g,'$1-');
  const isSeven = l => l.kind==='seven';
  const validLabel = l => isSeven(l) ? /^\d{10,40}$/.test(l.no) && (/^[1-4]{25,}$/.test(l.bars) || /^(?:https:|data:image\/)/.test(l.img)) : rawNo(l.no)===l.no;
  const labelName = l => isSeven(l) ? 'セブン 受付 '+(l.receipt||'…'+l.no.slice(-6)) : disp(l.no);

  // ---- 貯めたラベル ----
  // 作業リストはタブごと・3時間。ラベルは店舗ごとにTampermonkeyの保存領域へ置き、タブを閉じても読み直しても残す。
  // label: {id, shipping, path, no, product, nick, at, printed(印刷した時刻。0は未印刷), rest(同じ注文に未登録の荷物が残る)}
  // セブン‐イレブン: さらに {kind:'seven', receipt(受付番号), qty, bars(線の並び), img(線を読めないときの公式画像)}。no はバーコードの中の数字。
  const STASH='rakurakuLabelStashV1:', DAY=24*60*60*1000, KEEP_PRINTED=7*DAY, KEEP_WAITING=30*DAY;
  const nextPosition = (start,count) => (start-1+count)%40+1;
  function openStash(raw, now=Date.now()) {
    const s=raw && typeof raw==='object' ? raw : {};
    const labels=(Array.isArray(s.labels)?s.labels:[]).filter(l=>l && l.id && validLabel(l))
      .map(l=>({...(isSeven(l)?{kind:'seven',receipt:l.receipt||'',qty:Number(l.qty)||0,bars:l.bars||'',img:l.img||''}:{}),id:l.id,shipping:l.shipping||'',path:l.path||'',no:l.no,product:String(l.product||''),nick:String(l.nick||''),
        at:Number(l.at)||now,printed:Number(l.printed)||0,rest:!!l.rest}))
      .filter(l=>l.printed ? now-l.printed<KEEP_PRINTED : now-l.at<KEEP_WAITING);
    const position=Number.isInteger(s.position) && s.position>=1 && s.position<=40 ? s.position : 1;
    const last=s.last && Array.isArray(s.last.nos) && s.last.nos.length && Number.isInteger(s.last.start) ? {nos:[...s.last.nos],start:s.last.start} : null;
    return {labels,position,last};
  }
  // 印刷の結果を記録する。印刷できたら印刷済みにし、次の開始位置を使った分だけ進める。
  function settlePrint(stash, ok, now=Date.now()) {
    const last=stash.last;
    if(!last) return stash;
    if(ok) {
      stash.labels.forEach(l=>{if(last.nos.includes(l.no)) l.printed=now;});
      stash.position=nextPosition(last.start,last.nos.length);
    }
    stash.last=null;
    return stash;
  }
  // その注文の荷物をすべて登録したか
  const allStashed = (labels,id) => labels.some(l=>l.id===id) && !labels.some(l=>l.id===id && l.rest);
  function duplicate(labels, id, shipping, no) {
    if (!rawNo(no)) return '公式の送り状番号12桁が必要です。';
    if (labels.some(l => l.no === no)) return 'この送り状番号のラベルはすでに貯めてあります。';
    if (shipping && labels.some(l => l.id === id && l.shipping === shipping)) return 'この配送手続きは登録済みです。番号が変わった場合は旧ラベルを外してください。';
    return '';
  }
  // 画面の見える要素以外、メッセージ・入力欄・サイドバー・他の補助パネルは参照しない。
  const SKIP = 'aside, nav, footer, script, style, textarea, input, [hidden], [inert], [aria-hidden="true"], [contenteditable], [role="log"], [role="textbox"], [data-testid*="message" i], [class*="message" i], [class*="comment" i], #fc-shops-clickpost, #ms-shipping-fullscreen, #mss-print-root';
  function visible(el) {
    if (!el?.isConnected || el.closest(SKIP)) return false;
    if (el.checkVisibility) return el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
    return !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  }
  const textOf = el => el ? oneLine(el.innerText || '') : '';
  const all = (q, root=document) => [...root.querySelectorAll(q)];
  // 「セブン-イレブンで発送」を選んだあとに出る、メルカリShopsの「配送用バーコード」の見出し
  function barcodeHead() {
    const hits=document.evaluate("//body//*[not(*) and normalize-space(.)='配送用バーコード']",document,null,XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,null);
    for(let i=0;i<hits.snapshotLength;i++) if(visible(hits.snapshotItem(i))) return hits.snapshotItem(i);
    return null;
  }
  function here() {
    const route=getRoute(location.href);
    if(route) return route;
    // バーコードの画面は注文・配送手続きのURLの下に続きが付くことがある。その場合も同じ注文として扱う。
    const deeper=location.pathname.match(/^(\/seller\/shops\/[^/]+\/orders\/[^/]+(?:\/shippings\/[^/]+)?)\/[A-Za-z0-9_/-]+$/);
    return deeper && barcodeHead() ? getRoute(ORIGIN+deeper[1]) : null;
  }
  function loadImage(src,cors) {
    return new Promise((ok,ng)=>{
      const img=new Image();
      if(cors) img.crossOrigin='anonymous';
      img.onload=()=>ok(img);img.onerror=()=>ng(Error('画像を読み込めません'));img.src=src;
    });
  }
  function pixels(source,width,height) {
    const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height);ctx.drawImage(source,0,0,width,height);
    return ctx.getImageData(0,0,width,height);
  }
  // 見出しより後ろの画像から配送用バーコードを探す。{code,bars}、線を読めない画像なら {img}、まだ無ければ null。
  async function readBarcode() {
    const head=barcodeHead();
    if(!head) return null;
    let fallback=null;
    const media=all('img,canvas,svg').filter(el=>visible(el) && head.compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING && el.getBoundingClientRect().width>=120);
    for(const el of media.slice(0,5)) {
      try {
        let hit=null;
        if(el instanceof HTMLImageElement) {
          if(!el.complete || !el.naturalWidth) continue;
          const src=el.currentSrc || el.src;
          try {hit=scanBarcode(pixels(el,el.naturalWidth,el.naturalHeight));}
          catch { // 別サイトの画像は、許可付きで取り直せたときだけ中を読める
            try {const again=await loadImage(src,true);hit=scanBarcode(pixels(again,again.naturalWidth,again.naturalHeight));}
            catch {if(!fallback && /^https:/.test(src)) fallback={img:src};}
          }
        } else if(el instanceof HTMLCanvasElement) hit=scanBarcode(pixels(el,el.width,el.height));
        else {
          const box=el.getBoundingClientRect(), copy=el.cloneNode(true), w=Math.round(box.width*4), h=Math.round(box.height*4);
          if(!copy.getAttribute('viewBox')) copy.setAttribute('viewBox','0 0 '+box.width+' '+box.height);
          copy.setAttribute('xmlns','http://www.w3.org/2000/svg');copy.setAttribute('width',w);copy.setAttribute('height',h);
          hit=scanBarcode(pixels(await loadImage('data:image/svg+xml;charset=utf-8,'+encodeURIComponent(new XMLSerializer().serializeToString(copy))),w,h));
        }
        if(hit) return hit;
      } catch {}
    }
    return fallback;
  }
  const receiptNo = () => (document.body.innerText.normalize('NFKC').match(/受付番号\s*:?\s*(\d{10})(?!\d)/)||[])[1] || '';
  // 「発送待ちまとめ」が一覧から控えた注文（商品名・ニックネーム・個数）。一覧を読み込んでいないときの補助に読むだけ。
  function noted(shop,id) {
    for(const key of ['ms-shipping-summary-v1:'+shop,'ms-shipping-summary-v1']) {
      try {
        const o=JSON.parse(localStorage.getItem(key))?.orders?.[id];
        if(!o) continue;
        const names=(Array.isArray(o.products)?o.products:[]).map(shorten).filter(productText).join(' ／ ');
        return {product:names.length<=192?names:'',nick:cleanNick(o.buyer||''),qty:names && Number.isInteger(o.qty)?o.qty:0};
      } catch {}
    }
    return null;
  }
  function tableSnapshot() {
    const route=here();
    if (!route || route.order) return null;
    const names = ['注文番号','ステータス','購入者','注文商品','発送状況','配送方法'];
    const tables = all('table').filter(visible).map(table => {
      const heads = all('thead th',table).map(x=>norm(textOf(x)));
      return {table, heads};
    }).filter(o => names.every(t => o.heads.filter(h => h===t).length===1));
    if (tables.length!==1) return null;
    const {table,heads}=tables[0];
    if (table.closest('[aria-busy="true"]')) return null;
    const rows=[];
    let unresolved=0;
    for(const tr of all('tbody tr',table).filter(visible)) {
      const td = title => tr.cells[heads.indexOf(title)];
      if (!td('配送方法')) continue;
      const link=td('注文番号').querySelector('a[href]');
      const p=link && getRoute(link.href);
      const displayed=textOf(link);
      const explicit=/^(?:order_[A-Za-z0-9_-]+|[A-Za-z0-9]{22})$/.test(displayed);
      if (!p || p.shop!==route.shop || !p.order || p.shipping ||
          (explicit && 'order_'+displayed.replace(/^order_/,'')!==p.order)) {
        unresolved++;rows.push({id:p?.shop===route.shop?p.order:'',why:'注文リンクを確認できません'});continue;
      }
      const status = textOf(td('ステータス')), stage = textOf(td('発送状況')), method = textOf(td('配送方法'));
      const result=eligible(status,method,stage);
      const rec={id:p.order,path:p.path,...result,proof:[status,stage,method].map(norm).join('|')};
      if (!rec.why) {
        const item=td('注文商品');
        const hints=all('img[alt],a[href*="/products/"]',item).filter(visible).map(x=>x.alt || textOf(x));
        Object.assign(rec, itemData(item.innerText,hints), {nick:cleanNick(td('購入者').innerText)});
      }
      rows.push(rec);
    }
    if (!rows.length) return null;
    const nav = dir => all('button[aria-label="'+dir+' page"]').filter(visible);
    const prev=nav('Previous'), next=nav('Next');
    if (prev.length > 1 || next.length > 1) throw Error('複数のページ操作があります。基本情報タブだけを表示してください。');
    return {rows, prev:prev[0], next:next[0], ids:JSON.stringify(unique(rows.map(r=>r.id).filter(Boolean)).sort()), unresolved, sign:JSON.stringify(rows)};
  }
  const off = b => !b || b.disabled || b.getAttribute('aria-disabled')==='true';
  function collectPages(pages) {
    const byId=new Map(), excluded={};
    const add = why => excluded[why]=(excluded[why]||0)+1;
    let dup=0;
    for(const page of pages) for(const row of page) {
      if (!row.id) {add(row.why); continue;}
      const old=byId.get(row.id);
      if (!old) {byId.set(row.id,row);continue;}
      dup++;
      if (JSON.stringify(row)!==JSON.stringify(old)) byId.set(row.id,{id:row.id,why:'同じ注文の内容が不一致'});
    }
    const rows=[];
    for(const row of byId.values()) {
      if (row.why) add(row.why);
      else { const {proof,...safe}=row; rows.push(safe); }
    }
    return {rows,excluded,dup};
  }

  const FIELD_ACTIONS='button,[role="button"],input,select,textarea,[role="menu"],[role="menuitem"],svg';
  function fieldTokens(el) {
    if (!visible(el) || el.closest(FIELD_ACTIONS)) return [];
    const out=[];
    function walk(node,depth) {
      if(depth>7 || out.length>100) return;
      for(const child of node.childNodes) {
        if(child.nodeType===3) {const t=oneLine(child.nodeValue);if(t) out.push(t);}
        else if(child.nodeType===1 && visible(child) && !child.closest(FIELD_ACTIONS)) walk(child,depth+1);
      }
    }
    walk(el,0);
    return out;
  }
  function displayOrderId(text) {
    const s=oneLine(text);
    return /^(?:order_[A-Za-z0-9_-]{6,}|[A-Za-z0-9]{22})$/.test(s) ? 'order_'+s.replace(/^order_/,'') : '';
  }
  function orderEvidence(fields, expected) {
    const ids=[];
    let unreadable=false;
    if(!expected) return {proven:false,issue:''};
    for(const el of fields) {
      if (!el.matches('p,span,dt,th,td,div,label,strong,b') || el.closest(FIELD_ACTIONS)) continue;
      const t=textOf(el);
      if (!/^\s*注文番号/.test(t)) continue;
      const tokens=fieldTokens(el);
      if (tokens.length===1 && /^注文番号[:：]?$/.test(norm(tokens[0]))) {
        // 公式画面は「注文番号」の隣が値PとCopyボタンを含むDIV。値だけを完全一致で検証。
        const box=el.nextElementSibling;
        if(!box && el.parentElement && /^注文番号[:：]?$/.test(norm(textOf(el.parentElement)))) continue;
        const value=fieldTokens(box);
        if(value.length===1) {
          const id=displayOrderId(value[0]);
          if (id) ids.push(id); else unreadable=true;
        } else {
          ids.push(...value.map(displayOrderId).filter(Boolean));unreadable=true;
        }
      } else if (tokens.length===1 && !el.children.length) {
        const inline=t.match(/^\s*注文番号\s*[:：]?\s*(\S+)\s*$/);
        if (inline) {
          const id=displayOrderId(inline[1]);
          if (id) ids.push(id);
        }
      }
    }
    if(ids.some(s=>s!==expected)) return {proven:false,issue:'画面と注文番号が不一致'};
    if(unreadable) return {proven:false,issue:'公式の注文番号を確認できません'};
    return {proven:ids.length>0,issue:''};
  }
  function detailProduct(root) {
    const titles=[];
    let unknown=false;
    for(const li of all('li',root).filter(visible)) {
      const own=q=>all(q,li).filter(el=>el.closest('li')===li && visible(el) && !el.closest(FIELD_ACTIONS));
      const pics=own('img[alt]').filter(x=>productText(x.getAttribute('alt')));
      const ps=own('p');
      if(!pics.length || !ps.some(x=>/^(?:数量|個数)[:：]?\s*\d/.test(oneLine(textOf(x)).normalize('NFKC')))) continue;
      const matches=unique(ps.map(textOf).filter(t=>productText(t) &&
        pics.some(x=>oneLine(x.getAttribute('alt'))===t)));
      if(matches.length!==1) unknown=true;
      else titles.push(matches[0]);
    }
    const names=unique(titles);
    if (unknown || names.length>1) return {name:'',ambiguous:true};
    const name=names[0] ? shorten(names[0]) : '';
    return {name:productText(name) && name.length<=192 ? name : '',ambiguous:false};
  }
  // 予約番号、受付番号、QR番号や単なる12桁は候補にしない。番号が別行の場合も同一フィールド内だけ。
  function detailFacts() {
    const root=document.querySelector('main:not([hidden])')||document.body;
    const fields=all('dt,dd,th,td,div,p,span,strong,h1,h2,h3,h4,h5,li,label,button,a,small,b,[role="button"]',root)
      .filter(el=>el.childElementCount<5 && el.textContent.length<135 && visible(el));
    const numbers = [], issues = [], order=orderEvidence(fields,here()?.order);
    const product=order.proven ? detailProduct(root) : {name:'',ambiguous:false};
    if(order.issue) issues.push(order.issue);
    let ymt = false, pickup = false, step = null, rank = 0, slot = false, cancelled = false;
    const choose = (r, el, help) => { if (r>rank) {rank=r;step={el,help};} };
    for (const el of fields) {
      const t=textOf(el), n=norm(t);
      if (!t) continue;
      if (/^(?:ヤマト運輸)?(?:営業所|コンビニ|PUDO)(?:持込|へ持ち込み|での発送|で発送)(?:用|済|の2次元コード)/.test(n) || /^(?:持込用|持ち込み用|コンビニ発送用|営業所用)(?:の)?(?:QR|2次元|二次元)コード/.test(n)) issues.push('持込用コードの画面');
      const direct=labelledNo(t);
      if (direct) numbers.push(direct);
      else if (NO_LABEL.test(n)) {
        const next=el.nextElementSibling;
        if (next && visible(next)) {
          const d=rawNo(textOf(next));
          if (d) numbers.push(d);
          else if (/\d/.test(norm(textOf(next)))) issues.push('番号欄が複数または不明');
        }
      } else if (/^(?:ヤマト運輸)?送り状番号[:：]?\d/.test(n) && !el.children.length) issues.push('番号欄の形式が不明');
      if (/^(?:らくらくメルカリ便|ヤマト運輸の集荷サービスを利用して発送|ヤマト運輸の集荷サービス|集荷用情報)/.test(n)) ymt = true;
      if (/^(?:集荷(?:依頼|申込|申し込み|受付)(?:が|を)?(?:完了|済|受け付|受付|を?キャンセル|しました)|集荷予定(?:日|日時|時間)|集荷待ち|集荷依頼を取り消す|集荷のキャンセル|集荷をキャンセルする)/.test(n)) pickup = true;
      if (/^(?:支払い待ち|入金待ち|キャンセル済み?|キャンセル完了|発送済み?|発送完了|一部発送済み?|配送中|配送済み?|配達済み?|配達完了|取引完了|取引中止|集荷済み?|集荷完了|受取済み?|返品済み?)$/.test(n)
          || /^(?:集荷|集荷依頼|注文|取引)(?:が|を)?キャンセル(?:済|完了|しました|され)/.test(n)) cancelled=true;
      if (/^(?:ゆうゆうメルカリ便|クールメルカリ便|メルカリBiz配送|ネコポス)(?:$|[（(:])/.test(n)) issues.push('集荷対象外の配送方法');
      if (/^選択した商品の配送手続きをする$/.test(n)) choose(1,el,'商品・数量を確認し、公式の「選択した商品の配送手続きをする」を押してください。');
      else if (/^配送手続き中の商品$/.test(n)) choose(2,el,'手続き中の商品を開き、依頼済みでないか確認してください。');
      else if (/^(?:ヤマト運輸の)?集荷サービスを(?:利用して発送|依頼する)$/.test(n)) choose(3,el,'公式画面で「'+t+'」を選んでください。セブン‐イレブンで出すときは「セブン-イレブンで発送」を選び、バーコードの画面で貯めます。');
      else if (/^(?:集荷希望日|希望時間帯|集荷希望時間帯|商品サイズ|商品のサイズ)$/.test(n)) choose(4,el,'今回の荷物に合うサイズ・集荷希望日・時間帯を選んでください。ネコポスは対象外です。');
      else if (/^(?:ヤマト運輸[へに])?(?:集荷を依頼する|集荷依頼をする|集荷を申し込む|集荷依頼する)$/.test(n)) {
        choose(5,el,'サイズ・日時・内容を確認し、公式画面で集荷を申し込んでください。');
        slot = true;
      }
    }
    const options=all('select',root).filter(visible);
    for(const sel of options) if (norm(sel.selectedOptions?.[0]?.textContent).startsWith('ネコポス')) issues.push('ネコポスは集荷不可');
    if (cancelled) issues.push('支払い・配送・取消状態を要確認');
    const marked=unique(numbers);
    if (marked.length>1) issues.push('異なる送り状番号が複数あります。1荷物の配送手続き画面へ');
    const clear = issues.length===0 && marked.length===1;
    return {no:clear ? marked[0] : '', issues:unique(issues), step:step, pickup, ymt, slot, options, product};
  }
  // 画面のラベルと対応したネイティブ選択欄が2つともあるときだけ。サイズは一切コピーしない。
  function dateFields(options) {
    const found={date:[],time:[]};
    for (const sel of options) {
      if (sel.disabled || sel.multiple || sel.closest('dialog,[role=dialog]')) continue;
      const tags=[sel.getAttribute('aria-label'),...[...(sel.labels||[])].map(l=>l.textContent.replace(sel.textContent,''))];
      const previous=sel.previousElementSibling;
      if (previous && visible(previous)) tags.push(textOf(previous));
      const names=tags.map(norm).map(t=>t.replace(/[:*必須]+$/g,''));
      if (names.some(t=>/^(?:集荷希望日|集荷希望日付)$/.test(t))) found.date.push(sel);
      if (names.some(t=>/^(?:希望時間帯|集荷希望時間帯|集荷時間帯)$/.test(t))) found.time.push(sel);
    }
    if (found.date.length!==1 || found.time.length!==1 || found.date[0]===found.time[0]) return null;
    const date=found.date[0], time=found.time[0];
    if (date.form!==time.form) return null;
    return {date,time};
  }
  const dayKey = () => new Intl.DateTimeFormat('ja-JP', {timeZone:'Asia/Tokyo',dateStyle:'short'}).format(new Date());
  function slotSnapshot(pair) {
    if (!pair) return null;
    const pick = sel => sel.selectedOptions[0] && !sel.selectedOptions[0].disabled && sel.value ?
      oneLine(sel.selectedOptions[0].textContent) : '';
    const date=pick(pair.date), time=pick(pair.time);
    return date && time && /\d/.test(norm(date)) && /午前|午後|時|\d+:|指定なし/.test(norm(time)) && !/選択|未指定|選ん/.test(date+time)
      ? {date,time,day:dayKey()} : null;
  }
  function chosenOption(sel,label) {
    const opts=[...sel.options].filter(o=>!o.disabled && !o.parentElement?.disabled && o.value && oneLine(o.textContent)===label);
    return opts.length===1 ? opts[0] : null;
  }
  function setField(sel,opt) {
    if (sel.value===opt.value) return;
    const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
    set.call(sel,opt.value);
    sel.dispatchEvent(new Event('input',{bubbles:true}));
    sel.dispatchEvent(new Event('change',{bubbles:true}));
  }
  const tabReady=()=> typeof GM!=='undefined' && ['getTab','saveTab','getValue','setValue'].every(k=>typeof GM[k]==='function');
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
  async function boot() {
    if (window!==window.top || location.origin!==ORIGIN || document.getElementById('rakuraku-tab-40')) return;
    let session=null, store={}, busy=false, scanning=null, folded=true, info='', panel=null, pollTimer=0;
    let routeKey='', activeTabOK=tabReady(), manualNo='', draft=null, review='', printView=null;
    let stash=openStash(null), stashShop='', touchedPath='', autoPath='', autoTries=0, seven=false;
    const pick=new Map(); // 印刷するラベルの選択（既定は未印刷だけ）
    const host=document.createElement('div');
    host.id='rakuraku-tab-40'; host.style.cssText='position:fixed;z-index:2147483624;right:18px;bottom:86px;display:block;max-width:calc(100vw - 20px);';
    const shadow=host.attachShadow({mode:'closed'});
    const node=(tag,txt,cl,parent=panel)=>{
      const n=document.createElement(tag);
      if (txt!==undefined && txt!==null) n.textContent=txt;
      if(cl) n.className=cl;
      parent?.append(n);return n;
    };
    const css=node('style',CSS,null,shadow);
    const frame=node('div','','',shadow);
    frame.setAttribute('lang','ja');
    document.body.append(host);
    // :host の !important が優先されるので、位置はCSS変数で渡す
    makeMovable(host,shadow,'.top,.fab','rakurakuPickupPanelPos',at=>{
      const set=(k,v)=>host.style.setProperty('--fc-'+k,v);
      set('left',at?at.left+'px':'auto');set('top',at?at.top+'px':'auto');
      set('right',at?'auto':'18px');set('bottom',at?'auto':'82px');
    });
    try { if (activeTabOK) store=await GM.getTab() || {}; } catch {activeTabOK=false;}
    const get = id => session?.rows.find(a=>a.id===id);
    const act = () => get(here()?.order);
    const pending = () => session?.rows.filter(r=>!r.done && !r.skip) || [];
    const latest = () => session && readState(here()?.shop,session);
    const waiting = () => stash.labels.filter(l=>!l.printed);
    const editing = () => !review && (seven || !!act()); // 入力中の画面は、裏の更新で描き直さない
    const chosen = l => pick.has(l.no) ? pick.get(l.no) : !l.printed;
    function syncRows() {
      session?.rows.forEach(r=>{if(!r.done && allStashed(stash.labels,r.id)) {r.done=true;r.skip=false;}});
    }
    async function loadStash() {
      const shop=here()?.shop;
      if(!shop || !activeTabOK) return;
      stash=openStash(await GM.getValue(STASH+shop,null));stashShop=shop;syncRows();
    }
    // 別のタブで貯めた分を消さないよう、必ず読み直してから書く。
    async function mutate(change) {
      const shop=here()?.shop;
      if(!shop || !activeTabOK) throw Error('ラベルを保存できません。Tampermonkeyで開き直してください。');
      await navigator.locks.request(STASH+shop,async()=>{
        const fresh=openStash(await GM.getValue(STASH+shop,null));
        change(fresh);
        try {await GM.setValue(STASH+shop,fresh);}
        catch {throw Error('ラベルを保存できませんでした。もう一度押してください。');}
        stash=fresh;stashShop=shop;
      });
      syncRows();
    }
    // v1.1.1まではラベルをタブの作業リストに持っていた。残っていれば貯める方へ移す。
    async function adoptOldLabels() {
      const old=session?.labels;
      if(!old) return;
      if(old.length) await mutate(s=>old.forEach(l=>{
        if(rawNo(l.no)===l.no && !s.labels.some(a=>a.no===l.no)) s.labels.push({id:l.id,shipping:l.shipping||'',path:get(l.id)?.path||'',no:l.no,
          product:l.product,nick:l.nick,at:Date.now(),printed:l.printed?Date.now():0,rest:!get(l.id)?.done});
      }));
      delete session.labels;await save();
    }
    async function save() {
      if(!activeTabOK) throw Error('このタブの保存機能を利用できません。Tampermonkeyで開き直してください。');
      if(session) { session.at=Date.now();store[KEY]=session; } else delete store[KEY];
      try { await GM.saveTab(store); }
      catch {
        try {store=await GM.getTab()||{};session=readState(here()?.shop,store[KEY]);}
        catch {session=null; activeTabOK=false;}
        render();throw Error('タブへの保存ができなかったため、次の注文へは移動していません。');
      }
    }
    function alertUser(s) {
      info=s;
      const note=frame.querySelector('.notice');
      if(note) {note.textContent=s;note.hidden=!s;}
    }
    function button(txt,fn,cl='',parent=panel) {
      const b=node('button',txt,cl,parent); b.type='button';
      b.addEventListener('click', async e=>{
        if (!e.isTrusted || b.disabled || (busy && !b.classList.contains('stop'))) return;
        if (b.classList.contains('stop')) {fn();return;}
        if (!here() || (session && !latest())) {
          session=null;draft=null;info='作業期限または店舗が変わりました。もう一度一覧から読み込んでください。貯めたラベルは残っています。';render();return;
        }
        busy=true;
        try {await fn();}
        catch (err) {alertUser(err?.message||'公式画面で状態を再確認してください。');}
        finally {busy=false;}
      });
      return b;
    }
    function field(label,value,root,props={}) {
      const l=node('label','','field',root);node('span',label,'',l);
      const f=node('input',null,'',l);f.type='text';f.autocomplete='off';f.spellcheck=false;f.value=value;
      for(const [k,v] of Object.entries(props)) f.setAttribute(k,v);
      return f;
    }
    function check(label,root) {
      const l=node('label','','check',root);
      const f=node('input',null,'',l);f.type='checkbox';node('span',label,'',l);return f;
    }
    function revokePreview() {
      if (printView && !printView.closed) try { printView.close(); } catch {}
      printView=null;
    }
    function progress(s) {
      const t=frame.querySelector('.progress');
      if(t) t.textContent=s;
    }
    async function readPages(allPages) {
      const h=here();
      if (!h || h.order) throw Error('注文一覧の基本情報タブで実行してください。');
      if (!tableSnapshot()) throw Error('基本情報の注文表が見つかりません。表示後に再試行してください。');
      const startScope=scope(location.href), control={stop:false};
      const pages=[];
      scanning=control;info='';render();
      function checkActive() {
        if (scanning!==control || control.stop) throw Error('読込を中止しました。前のリストのままです。');
        if (here()?.shop!==h.shop || here()?.order || scope(location.href)!==startScope) throw Error('画面・絞り込みが変わったため中止しました。基本情報から再実行してください。');
      }
      async function settle(before,dir='') {
        let last='', stableSince=0;
        const until=performance.now()+24000;
        while(performance.now()<until) {
          checkActive();
          const snap=tableSnapshot();
          // 遷移中は前後ボタンが一時的に両方無効になる。新しい注文集合と逆方向の操作復帰が両方必要。
          const reverse=dir==='next' ? 'prev' : 'next';
          const moved=!before || (snap?.ids!==before && snap?.ids!=='[]' && !off(snap?.[reverse]));
          const usable=!allPages || !snap?.unresolved && snap?.ids!=='[]';
          // 最初の表で前後とも押せないのは「1ページだけ」か「読み込み中」。3秒変わらなければ1ページだけとみなす。
          const bothOff=allPages && !before && !!snap?.prev && !!snap?.next && off(snap.prev) && off(snap.next);
          if (snap && moved && usable) {
            const sig=snap.sign+off(snap.next)+off(snap.prev);
            const t=performance.now();
            if (sig!==last) {last=sig;stableSince=t;}
            else if (t-stableSince>=(bothOff?3000:before?520:300)) return snap;
          } else {last='';stableSince=0;}
          await delay(155);
        }
        throw Error((before?'ページ移動を確認できません。':'一覧の注文リンクやページ状態を確認できません。')+
          '全件として扱わず、中止しました。公式の一覧に戻り、「このページのみ」で確認できます。');
      }
      async function move(snap,dir) {
        checkActive();
        const now=tableSnapshot();
        if(!now || now.sign!==snap.sign || off(now[dir]) || (now[dir].form && now[dir].type!=='button')) throw Error('一覧が変更されました。安全のため初めからやり直してください。');
        // 唯一自動で押す公式ボタン。Next / Previous page のみ。
        now[dir].click();
        return settle(snap.ids,dir);
      }
      try {
        let snap=await settle(''), reachedFirst=false, complete=false;
        if(allPages) {
          if(!snap.prev && !snap.next) throw Error('ページ送りが見つかりません。絞り込みを確認し「このページのみ」を選んでください。');
          if (!snap.prev || !snap.next) throw Error('先頭・末尾を確認できません。「このページのみ」で確認できます。');
          const back=new Set();
          while(!off(snap.prev)) {
            if(back.has(snap.ids)||back.size>=CAP) throw Error('先頭ページを確認できません。読込を中止しました。');
            back.add(snap.ids);progress('先頭に移動中 '+back.size+'…');
            snap=await move(snap,'prev');
          }
          reachedFirst=!!snap.prev && off(snap.prev);
        }
        const seen=new Set();
        while(true) {
          if(seen.has(snap.ids) || pages.length>=CAP) throw Error('ページの循環または上限に達したため中止しました。絞り込みを変更してください。');
          if (allPages && (snap.unresolved || snap.ids==='[]' || !snap.next || !snap.prev || (pages.length>0 && off(snap.prev)))) throw Error('ページ位置を確認できません。一覧の自動切替が終わってから再試行してください。');
          seen.add(snap.ids);pages.push(snap.rows);
          progress(pages.length+'ページ読込済み…');
          if(!allPages || off(snap.next)) break;
          snap=await move(snap,'next');
        }
        checkActive();
        complete=!!(allPages&&reachedFirst&&snap.next&&off(snap.next));
        if(allPages && !complete) throw Error('最終ページを確認できません。');
        const data=collectPages(pages);
        const count=pages.reduce((n,p)=>n+p.length,0);
        session={...data,shop:h.shop,at:Date.now(),pages:pages.length,count,complete,list:location.pathname+location.search,
          slot:session?.slot||null,focus:''};
        await loadStash();await save();
        info=data.dup?'重複した注文行が'+data.dup+'件あります。注文ごとに照合してください。':'';
      } catch(e) { info=e.message; }
      finally {scanning=null;render();}
    }
    async function go(row) {
      if(!row || !latest() || row!==get(row.id)) throw Error('リストを再確認してください。');
      const p=getRoute(row.path);
      if(!p || p.shop!==here().shop || p.order!==row.id || p.shipping) throw Error('注文リンクが不一致です。');
      session.focus=row.id;await save();
      if (here()?.shop!==session.shop) return;
      location.assign(p.path);
    }
    async function toList() {
      const list=getRoute(session.list);
      if(!list || list.shop!==here()?.shop || list.order) throw Error('元の注文一覧に戻ってください。');
      session.focus='';await save();
      if(here()?.shop===session.shop) location.assign(session.list);
    }
    async function advance(from) {
      const next=pending().find(r=>r.id!==from);
      if(next) await go(next);
      else {session.focus='';await save();review='labels';render();}
    }
    async function useSlot(id, path) {
      const inScope=()=>here()?.path===path && act()?.id===id && session.slot?.day===dayKey();
      if(!inScope()) throw Error('今日の希望日時を選び直してください。');
      const f=detailFacts(), pair=dateFields(f.options), val=session.slot;
      if (f.no || f.issues.length || !pair || !chosenOption(pair.date,val.date) || f.pickup) throw Error('同じ集荷希望日を選べません。公式欄で選択してください。');
      setField(pair.date,chosenOption(pair.date,val.date));
      await delay(350);
      if (!inScope()) throw Error('画面が変わりました。入力はここで停止しました。');
      const next=detailFacts(), fresh=dateFields(next.options);
      if (!fresh || next.no || next.pickup || next.issues.length || oneLine(fresh.date.selectedOptions[0]?.textContent)!==val.date || !chosenOption(fresh.time,val.time)) throw Error('日時を両方反映できません。日付と時間帯を公式欄で再確認してください。');
      setField(fresh.time,chosenOption(fresh.time,val.time));
      await delay(230);
      const last=detailFacts(), check=slotSnapshot(dateFields(last.options));
      if (!inScope() || !check || check.date!==val.date || check.time!==val.time) throw Error('日時を反映できません。公式欄から選んでください。');
      alertUser('集荷日時を入れました：'+val.date+' / '+val.time+'。サイズを選び、申込は公式ボタンで行ってください。');
    }
    const slotText = slot => slot ? slot.date+' '+slot.time : '';
    const sameSlot = (a,b) => !!a && !!b && slotText(a)===slotText(b) && a.day===b.day;
    // 自分で選んだ集荷日時を覚える（今日の間だけ）。次の注文からは autoSlot が入れる。
    document.addEventListener('change',e=>{
      const target=e.target, path=here()?.path;
      if(!e.isTrusted || !(target instanceof HTMLSelectElement) || !latest() || !act()) return;
      setTimeout(async()=>{
        if(here()?.path!==path || !latest()) return;
        const pair=dateFields(detailFacts().options);
        if(!pair || (pair.date!==target && pair.time!==target)) return;
        touchedPath=path;
        const copy=slotSnapshot(pair);
        if(!copy || sameSlot(copy,session.slot)) return;
        session.slot=copy;
        try {await save();alertUser('集荷日時を覚えました：'+slotText(copy)+'。次の注文から自動で入れます（サイズは毎回選んでください）。');} catch {}
      },250);
    },true);
    // 覚えた集荷日時を、注文ごとに1回だけ自動で入れる。自分で選び直した画面には触らない。
    async function autoSlot(row, pair) {
      const path=here().path, slot=session.slot;
      if(busy || autoPath===path || touchedPath===path || !slot || slot.day!==dayKey()) return;
      if(sameSlot(slotSnapshot(pair),slot)) {autoPath=path;return;}
      if(!chosenOption(pair.date,slot.date)) { // 選択肢があとから入る画面があるので、約9秒は待つ
        if(++autoTries>=10) {autoPath=path;alertUser('前回の集荷日時（'+slotText(slot)+'）はこの注文では選べません。公式欄で選んでください。');}
        return;
      }
      autoPath=path;busy=true;
      try {await useSlot(row.id,path);}
      catch(err) {alertUser(err?.message||'集荷日時を入れられませんでした。公式欄で選んでください。');}
      finally {busy=false;}
    }
    function fallbackNumber() {
      const sel=window.getSelection();
      if (!sel || sel.rangeCount!==1 || sel.isCollapsed) return null;
      const range=sel.getRangeAt(0), box=range.commonAncestorContainer;
      const el=box.nodeType===1 ? box : box.parentElement;
      if (!el || !visible(el) || el.getRootNode()!==document || !el.closest('main,body') || el.closest('article[role="log"],form [contenteditable],textarea,button,a[href]') || el.textContent.length>150 || sel.toString().length>64) return null;
      const value=labelledNo(sel.toString());
      if (!value || labelledNo(el.innerText)!==value) return null;
      const before=range.startContainer.textContent?.[range.startOffset-1] || '';
      const after=range.endContainer.textContent?.[range.endOffset] || '';
      if (/\d/.test(norm(before+after))) return null;
      return {value, range:range.cloneRange(),el};
    }
    function currentNum(f) {
      if (f.issues.length) return '';
      if (f.no) return f.no;
      if (manualNo && manualNo.el.isConnected && visible(manualNo.el) && labelledNo(manualNo.range.toString())===manualNo.value) return manualNo.value;
      return '';
    }
    function statusOf(row) {
      if (row.skip) return '保留';
      if (row.done) return '登録済';
      if (stash.labels.some(l=>l.id===row.id)) return '残り確認';
      return row.mode==='check'?'手続き中':'未確認';
    }
    function actionsFor(row, area) {
      const path=here().path;
      const hint=node('div','','hint',area);
      const jump=button('公式の該当箇所へ',()=>{
        const el=detailFacts().step?.el;
        if (el && visible(el)) el.scrollIntoView({behavior:'smooth',block:'center'});
        else alertUser('該当する見出しを確認できません。公式画面をご確認ください。');
      },'sub',area);
      const slotBar=node('div','','actions',area);
      const remember=button('この集荷日時を覚える',async()=>{
        const f=detailFacts(), copy=slotSnapshot(dateFields(f.options));
        if (f.no || f.issues.length || f.pickup || !copy || act()?.id!==row.id) throw Error('公式の集荷日・時間帯を両方選んでください。');
        session.slot=copy;await save();alertUser('集荷日時を覚えました：'+slotText(copy)+'。次の注文から自動で入れます（サイズは毎回選んでください）。');refresh();
      },'sub',slotBar);
      const reuse=button('前回の日時を入れる',()=>useSlot(row.id,path),'sub',slotBar);
      const line=node('div','','slip',area);
      const readSelect=button('選んだ「送り状番号＋数字」を読む',()=>{
        const f=detailFacts();
        if(f.no || f.issues.length) throw Error('公式欄を再確認してください。');
        const val=fallbackNumber() || selected;
        if(!val || !val.el.isConnected || !visible(val.el) || labelledNo(val.range.toString())!==val.value) throw Error('取引画面で「送り状番号」と12桁を一緒に範囲選択してください。受付番号では登録できません。');
        manualNo=val;refresh();
      },'sub',area);
      // Shadow DOM 内のボタンにフォーカスが移る前に、本人が公式番号を範囲選択した時だけ読む。
      let selected=null;
      readSelect.addEventListener('pointerdown',e=>{ if(e.isTrusted) selected=fallbackNumber(); });
      const edit=node('div','','fields',area);
      const entry=get(row.id);
      const same=draft?.id===row.id && draft.path===path;
      let editedProduct=!!(same && draft.productEdited);
      const productOf = f => {
        if(f.issues.length || f.product.ambiguous || stash.labels.some(l=>l.id===row.id) ||
            (here()?.shipping && entry.multi)) return '';
        return f.product.name || (productText(entry.product) ? entry.product : '');
      };
      const prod=field('今回の荷物の商品',editedProduct ? draft.product : '',edit,{maxlength:'192',placeholder:'商品名を確認して入力'});
      const nick=field('ニックネーム',same ? draft.nick : entry.nick,edit,{maxlength:'48',placeholder:'本名・氏名を入れない'});
      const note=node('div','','fine',area);
      note.textContent=(entry.qty?'注文合計 '+entry.qty+'点。':'')+'同じ注文を分けるときは、今回の荷物の中身だけに修正してください。';
      const verifyPickup=check('集荷の依頼は完了している（持込用ではない）',area);
      const more=check('この注文には別の荷物もある（1枚貯めてこの注文を続ける）',area);
      const single=entry.qty===1 && !entry.multi;
      let live='', lastKey='';
      const add=button('貯めて次へ',async()=>{
        const now=here(), f=detailFacts(), no=currentNum(f);
        if(!latest() || !now || now.path!==path || act()!==row || row.done ||
           !no || no!==live || f.issues.length || f.slot || (!f.pickup && !verifyPickup.checked)) {
          refresh();throw Error('画面・番号が変わりました。表示を確認して、もう一度押してください。');
        }
        if(!editedProduct && productOf(f)!==prod.value) {
          refresh();throw Error('公式の商品表示が変わりました。確認して、もう一度押してください。');
        }
        const product=oneLine(prod.value), nickname=oneLine(nick.value), rest=more.checked;
        if (!productText(product) || !mayPrint(nickname)) throw Error('商品とニックネームを確認してください。本名・連絡先は入れないでください。');
        if (rest && !now.shipping) throw Error('分割時は個別の配送手続き画面で登録してください。');
        if(!fitsText(product, nickname)) throw Error('商品名またはニックネームが長く、枠に入りません。区別できる短い表記に直してください。');
        await mutate(s=>{
          const conflict=duplicate(s.labels,row.id,now.shipping,no), history=s.labels.filter(a=>a.id===row.id);
          if (conflict) throw Error(conflict);
          if (history.length && (!now.shipping || history.some(l=>!l.shipping))) throw Error('分割時は個別の配送手続き画面から1荷物ずつ確認してください。');
          history.forEach(l=>{l.rest=false;});
          s.labels.push({id:row.id,shipping:now.shipping,path:now.path,no,product,nick:nickname,at:Date.now(),printed:0,rest});
        });
        row.done=!rest;row.skip=false;row.nick=nickname;
        if(rest) row.product='';
        draft=null;manualNo='';info='';await save();
        if(rest) {
          info='1枚貯めました。次の荷物は個別の配送手続き画面で確認してください。';
          review='';render();
        } else await advance(row.id);
      },'primary',area);
      for(const x of [prod,nick]) x.addEventListener('input',()=>{
        if (x===prod) editedProduct=true;
        draft={id:row.id,path,product:prod.value,productEdited:editedProduct,nick:nick.value};refresh();
      });
      more.addEventListener('change',refresh);verifyPickup.addEventListener('change',refresh);
      function refresh() {
        if(!area.isConnected || here()?.path!==path || act()!==row) return;
        const f=detailFacts(), no=currentNum(f);
        if(!editedProduct) {
          const value=productOf(f);
          if(prod.value!==value) prod.value=value;
        }
        const slotPair=dateFields(f.options), conflict=no ? duplicate(stash.labels,row.id,here().shipping,no) : '';
        const key=[no,conflict,...f.issues,f.slot,f.pickup].join(':');
        if(lastKey!==key) {verifyPickup.checked=false;if(lastKey && no) alertUser('');lastKey=key;}
        live=no;
                const blocked=!!(f.issues.length || !no || conflict || f.slot);
        const prior=(row.mode==='check' || row.done || stash.labels.some(l=>l.id===row.id));
        const help=prior?'手続き中または登録済み。二重に申し込まず、公式画面で状況を確認してください。':(f.step?.help||'商品・数量 → 集荷サービス → サイズ・希望日時 → 公式画面で集荷依頼。');
        hint.textContent=f.issues.length ? f.issues.join(' ／ ') : no && !conflict && !blocked ?
          (f.pickup ? '集荷の依頼済みと送り状番号を確認しました。商品とニックネームが合っていれば、下のボタンだけで貯められます。':'送り状番号はありますが、集荷の依頼が完了した表示を確認できません。完了しているときだけチェックを入れてください。') : help;
        hint.classList.toggle('warn',prior||!!f.issues.length);
        jump.hidden=!f.step || !!f.issues.length || !!no;
        const slotOK=slotPair && !prior && !f.pickup && !f.issues.length && !no;
        const picked=slotOK && slotSnapshot(slotPair);
        slotBar.hidden=!slotOK;remember.hidden=!picked || sameSlot(picked,session.slot);
        reuse.hidden=!slotOK || !session.slot || session.slot.day!==dayKey() || sameSlot(picked,session.slot);
        if(!reuse.hidden) reuse.textContent=slotText(session.slot)+' を入れる';
        if(slotOK) autoSlot(row,slotPair);
        line.textContent=f.issues.length ? '登録保留' : no ? '送り状番号 '+disp(no) : '送り状番号　未取得';
        readSelect.hidden=!!no || !!f.issues.length;
        line.classList.toggle('ready',!!no&&!conflict&&!blocked);
        note.textContent=conflict || (entry.qty ? '注文合計 '+entry.qty+'点。' : '')+(entry.multi||more.checked?'複数・分割ならこの荷物の中身と個数だけに直してください。':'商品サイズ・数量は荷物と照合してください。');
        verifyPickup.parentElement.hidden=blocked || f.pickup;more.parentElement.hidden=blocked || (single && !more.checked);
        add.textContent=more.checked?'この1枚を貯めて続ける':pending().length>1?'貯めて次へ':'貯めて印刷へ';
        add.disabled=blocked || (!f.pickup && !verifyPickup.checked) || !productText(prod.value) || !mayPrint(nick.value);
      }
      refresh();pollTimer=setInterval(()=>{if(!document.hidden) refresh();},900);
    }
    function stats() {
      const bar=node('div','','stats');
      for (const [name,num] of [['候補',session.rows.length],['未確認',pending().length],['保留',session.rows.filter(a=>a.skip).length],['未印刷',waiting().length]]) {
        const item=node('div',null,'',bar);node('b',String(num),'',item);node('span',name,'',item);
      }
    }
    function queueList() {
      const summary=node('div','','fine');
      summary.textContent=(session.complete?'現在の絞り込み・全':'表示中の')+session.pages+'ページ / '+session.count+'行。'+
        (Object.entries(session.excluded).map(([k,n])=>k+' '+n+'件').join('・')||'対象外なし')+(session.dup?' ／ 重複行 '+session.dup:'');
      node('div','対象はらくらく便の発送待ち。サイズ・集荷可否は取引ごとに確認してください。','hint');
      if(pending().length) button('未確認の先頭を開く →',()=>go(pending()[0]),'primary');
      const list=node('div','','orders');
      session.rows.forEach((row,i)=>{
        const card=node('div','','order',list);
        const head=node('div','','between',card);
        node('b',String(i+1).padStart(2,'0')+'　'+(row.nick||'ニックネーム要確認'),'title',head);
        node('span',statusOf(row),row.mode==='check'||row.skip?'badge warning':'badge',head);
        node('div',productText(row.product)?row.product:'取引画面で商品名を確認','product',card);
        const controls=node('div','','between',card);node('span','注文 …'+row.id.slice(-7)+(row.qty?' ／ '+row.qty+'点':''),'fine',controls);
        button('注文を開く',()=>go(row),'sub',controls);
      });
    }
    // セブン‐イレブンの「配送用バーコード」の画面。一覧を読み込んでいなくても貯められる。
    function sevenForm(area) {
      const p=here(), row=act(), known=row||noted(p.shop,p.order);
      const again=stash.labels.some(l=>l.id===p.order);
      const hint=node('div','配送用バーコードを読み取っています。','hint',area);
      const line=node('div','受付番号　確認中','slip',area);
      const edit=node('div','','fields',area);
      const same=draft?.id===p.order && draft.path===p.path;
      const official=detailFacts().product;
      const guess=official.name || (productText(known?.product)?known.product:'');
      const prod=field('商品',same?draft.product:again||official.ambiguous?'':guess,edit,{maxlength:'192',placeholder:'荷物を見分けられる商品名'});
      const nick=field('ニックネーム（なくても可）',same?draft.nick:known?.nick||'',edit,{maxlength:'48',placeholder:'本名・氏名を入れない'});
      const qty=field('個数',same?draft.qty:again||!known?.qty?'':String(known.qty),edit,{inputmode:'numeric',maxlength:'3',placeholder:'空ならラベルに出しません'});
      const more=check('この注文には別の荷物もある',area);
      more.parentElement.hidden=!row || (row.qty===1 && !row.multi);
      let live=null, receipt='', reading=false;
      const next=row && pending().some(r=>r!==row);
      const add=button(next?'貯めて次へ':'ラベルを貯める',async()=>{
        const now=here(), fresh=await readBarcode(), no=receiptNo();
        if(!now || now.path!==p.path || !seven || !fresh || !live || fresh.code!==live.code || fresh.img!==live.img || no!==receipt || problem()) {
          await refresh();throw Error('画面が変わりました。表示を確認して、もう一度押してください。');
        }
        const product=oneLine(prod.value), nickname=oneLine(nick.value), count=Number(oneLine(qty.value).normalize('NFKC'))||0;
        const label={kind:'seven',id:p.order,shipping:p.shipping,path:p.path,no:live.code||receipt,receipt,qty:count,bars:live.bars||'',img:live.img||'',
          product,nick:nickname,at:Date.now(),printed:0,rest:more.checked};
        if(!fitsFace(label)) throw Error('商品名が長く、枠に入りません。区別できる短い表記に直してください。');
        await mutate(s=>{
          const history=s.labels.filter(l=>l.id===p.order);
          if(s.labels.some(l=>l.no===label.no)) throw Error('このバーコードはすでに貯めてあります。');
          if(history.length && !history.some(l=>l.rest)) throw Error('この注文のラベルはすでに貯めてあります。バーコードを作り直した場合は、「貯めたラベル」で前のラベルを外してください。');
          history.forEach(l=>{l.rest=false;});
          s.labels.push(label);
        });
        draft=null;info='';
        if(row) {row.done=!more.checked;row.skip=false;await save();}
        if(row && row.done && next) {await advance(row.id);return;}
        info='貯めました。未印刷は'+waiting().length+'枚です。';render();
      },'primary',area);
      function problem() {
        if(!live) return 'バーコードがまだ表示されていないか、読み取れません。画面の表示を待ってください。';
        if(!receipt) return '受付番号を確認できません。公式画面を確認してください。';
        if(live.code && !live.code.includes(receipt)) return 'バーコードと受付番号が一致しません。ページを再読み込みしてください。';
        if(!productText(prod.value)) return '商品名を入れてください。貯めて印刷したときに、どの荷物のラベルか分からなくなります。';
        if(oneLine(nick.value) && !mayPrint(nick.value)) return 'ニックネームを確認してください。本名・連絡先は入れないでください。';
        if(oneLine(qty.value) && !/^[1-9]\d{0,2}$/.test(oneLine(qty.value).normalize('NFKC'))) return '個数は数字で入れてください。';
        return '';
      }
      function show() {
        const wrong=problem();
        hint.textContent=wrong || (live.code?'バーコードを読み取り、受付番号と一致しました。商品が合っていれば貯められます。':'バーコードの線を読み取れないため、公式の画像のまま印刷します。印刷後、読み取れる大きさか確かめてください。');
        hint.classList.toggle('warn',!!wrong || !live?.code);
        line.textContent='受付番号　'+(receipt||'確認中');line.classList.toggle('ready',!wrong);
        add.disabled=!!wrong;
      }
      async function refresh() {
        if(reading) return;
        reading=true;
        try {live=await readBarcode();receipt=receiptNo();} finally {reading=false;}
        if(!line.isConnected) return;
        // 別のタブで貯めた直後など。受付番号まで一致したときだけ「貯めてあります」に切り替える
        if(receipt && live?.code?.includes(receipt) && stash.labels.some(l=>l.no===live.code)) render();
        else show();
      }
      for(const x of [prod,nick,qty]) x.addEventListener('input',()=>{draft={id:p.order,path:p.path,product:prod.value,nick:nick.value,qty:qty.value};show();});
      show();refresh();pollTimer=setInterval(()=>{if(!document.hidden && !busy) refresh();},900);
    }
    function sevenPage() {
      const p=here(), row=act(), saved=stash.labels.find(l=>isSeven(l) && l.id===p.order && l.no.includes(receiptNo()||'?'));
      node('b','セブン‐イレブンの配送用バーコード　注文 …'+p.order.slice(-7),'title');
      if(!saved) {sevenForm(panel);return;}
      node('div','このバーコードは貯めてあります（'+(saved.printed?'印刷済み':'未印刷')+'）。'+(row?'':'続けて貯めるときは、次の注文のバーコードの画面を開いてください。'),'hint');
      button('貯めたラベルを見る・印刷（未印刷 '+waiting().length+'枚）',()=>{review='labels';info='';render();},waiting().length?'primary':'sub');
      if(row && pending().length) button('未確認の先頭へ',()=>go(pending()[0]),'sub');
    }
    function openLabel(l) {
      const p=getRoute(l.path);
      if(!p || p.shop!==here()?.shop || p.order!==l.id) throw Error('注文を開けません。注文一覧から開いてください。');
      location.assign(p.path);
    }
    async function finishPrint(ok) {
      const count=stash.last?.nos.length || 0;
      if(!count) return;
      await mutate(s=>settlePrint(s,ok));
      if(ok) pick.clear();
      revokePreview();
      info=ok?count+'枚を印刷済みにしました。次は'+stash.position+'番目の面から印刷します。':'';
      if(!scanning && !editing()) render();
    }
    function labelList() {
      if(stash.last) {
        const box=node('div','','ask');
        node('b','さっきの'+stash.last.nos.length+'枚は、用紙に印刷できましたか？','',box);
        const answers=node('div','','actions',box);
        button('印刷できた',()=>finishPrint(true),'primary yes',answers);
        button('印刷していない',()=>finishPrint(false),'sub',answers);
      }
      if(!stash.labels.length) {node('div','貯めたラベルはまだありません。公式画面で集荷を依頼して送り状番号が出たとき、またはセブン‐イレブンの配送用バーコードが出たときに貯められます。','hint');return;}
      // 用紙と同じ並びから、印刷を始める面を選ぶ
      let start=stash.position;
      const sheet=node('div','','sheetmap');sheet.setAttribute('role','group');sheet.setAttribute('aria-label','印刷を始める面');
      node('b','▲ シートの上辺（この向きで給紙）','',sheet);
      const cells=Array.from({length:40},(_,i)=>{
        const cell=button(String(i+1),async()=>{start=i+1;counts();await mutate(s=>{s.position=start;});},'cell',sheet);
        cell.setAttribute('aria-label',(i+1)+'番目の面から');return cell;
      });
      const hint=node('div','','fine');
      const sel=()=>stash.labels.filter(chosen);
      const preview=button('まとめて印刷',async()=>{
        const labels=sel();
        if(!labels.length) throw Error('印刷するラベルを選んでください。');
        if(!labels.every(l=>validLabel(l) && productText(l.product) && (mayPrint(l.nick) || isSeven(l) && !l.nick)) || unique(labels.map(a=>a.no)).length!==labels.length) throw Error('番号または内容を再確認してください。');
        revokePreview();
        printView=previewWindow(labels,start,()=>finishPrint(true)); // 別窓を許可してもらうため、保存より先に開く
        await mutate(s=>{s.position=start;s.last={nos:labels.map(l=>l.no),start};});render();
      },'primary');
      const paper=node('details','','paper');node('summary','用紙の入れ方（▲側を先に給紙）','',paper);
      node('div','印刷面が上か下かはプリンターで逆になります。最初は普通紙で試し刷りし、位置と裏表を確かめてからラベルシートを入れてください。印刷は「実際のサイズ（100%）」・余白なしで。','',paper);
      const tools=node('div','','actions');
      const toggle=button('',()=>{
        const on=sel().length>0;
        stash.labels.forEach(l=>pick.set(l.no,!on && !l.printed));
        boxes.forEach(([l,box])=>{box.checked=chosen(l);});counts();
      },'sub',tools);
      const boxes=[];
      function counts(){
        const n=sel().length;
        cells.forEach((cell,i)=>{
          cell.classList.toggle('start',i+1===start);cell.classList.toggle('used',i+1>start && i+1<start+n);
          cell.setAttribute('aria-pressed',String(i+1===start));
        });
        preview.disabled=!n;preview.textContent=n?n+'枚をまとめて印刷':'印刷するラベルを選ぶ';
        toggle.textContent=n?'全部はずす':'未印刷を全部えらぶ';
        const pages=Math.ceil((n+start-1)/40);
        hint.textContent=n?'赤い面から'+n+'枚分（色の付いた面）に印刷します。'+(pages>1?'続きは新しい用紙の1番目から。A4 '+pages+'枚。':'')+'印刷後、次の面へ自動で進みます。':start+'番目の面から印刷します。';
      }
      const cards=node('div','','orders');
      // 未印刷を先に、貯めた順で並べる
      [...waiting(),...stash.labels.filter(l=>l.printed)].forEach(l=>{
        const wrap=node('div','','order',cards);
        const top=node('div','','between',wrap);
        const box=check(labelName(l),top);box.checked=chosen(l);boxes.push([l,box]);
        box.addEventListener('change',()=>{pick.set(l.no,box.checked);counts();});
        node('span',l.printed?'印刷済':'未印刷',l.printed?'badge done':'badge',top);
        node('div',l.product,'product',wrap);node('div',[l.qty?'×'+l.qty:'',l.nick,'注文 …'+l.id.slice(-7)].filter(Boolean).join('　／ '),'fine',wrap);
        const buttons=node('div','','actions',wrap);
        if(getRoute(l.path)) button('公式で確認',()=>openLabel(l),'sub',buttons);
        button('ラベルを外す',async()=>{
          if(!confirm('このラベルを消します。公式の配送手続きはキャンセルされません。')) return;
          revokePreview();await mutate(s=>{s.labels=s.labels.filter(a=>a.no!==l.no);s.last=null;});pick.delete(l.no);
          const row=get(l.id);
          if(row) {row.done=false;row.skip=true;row.mode='check';await save();}
          render();
        },'sub',buttons);
      });
      counts();
      const printed=stash.labels.length-waiting().length;
      if(printed) button('印刷済みの'+printed+'枚を消す',async()=>{
        if(!confirm('印刷済みの'+printed+'枚を一覧から消します。もう一度印刷できなくなります。')) return;
        await mutate(s=>{s.labels=s.labels.filter(l=>!l.printed);});render();
      },'sub');
    }
    function render() {
      clearInterval(pollTimer);pollTimer=0;
      frame.replaceChildren();panel=frame;
      const p=here();
      if(!p || (p.order && !session && !seven && !stash.labels.length)) return;
      if(folded && !scanning) {
        const op=button('らくらく集荷・40面'+(waiting().length?'　未印刷'+waiting().length+'枚':''),()=>{folded=false;render();},'fab');
        op.setAttribute('aria-label','らくらく集荷・40面を開く');return;
      }
      panel=node('section','','panel',frame);
      const top=node('div','','top');top.title='ドラッグで移動・ダブルクリックで元の位置';
      node('b','らくらく集荷　/　40面　v'+VERSION,'',top);
      if (!scanning) button('閉じる',()=>{folded=true;render();},'close',top);
      const body=node('div','','body');panel=body;
      const note=node('div',info,'notice');note.setAttribute('role','status');note.hidden=!info;
      if (!activeTabOK) {node('p','Tampermonkeyのタブ保存を利用できません。Tampermonkeyで有効にし直してください。','warn');return;}
      if (scanning) {
        node('div','一覧を確認中。読み込みが終わるまでタブや絞り込みを変えないでください。','progress');
        button('読込を中止',()=>{if(scanning) scanning.stop=true;},'stop');return;
      }
      if(!session && seven && !review) sevenPage();
      else if(!session && (p.order || review==='labels')) {
        if(p.order && !seven) node('div','集荷のラベルを貯めるには、先に注文一覧で「全ページを読み込む」を押してください。セブン‐イレブンは、配送用バーコードの画面でそのまま貯められます。','hint');
        labelList();
        if(!p.order || seven) button('← 戻る',()=>{review='';info='';render();},'sub');
      } else if(!session) {
        if(stash.labels.length) button('貯めたラベルを見る・印刷（未印刷 '+waiting().length+'枚）',()=>{review='labels';info='';render();},waiting().length?'primary':'sub');
        node('h3','発送する注文をまとめる');
        node('div','「基本情報」で発送待ちを表示し、不要な絞り込みを外してください。表示中の条件で、先頭から最後まで順に確認します。','hint');
        node('div','① らくらく便の候補を抽出\n② 1件ずつ公式画面で手続き（集荷／セブン‐イレブン）\n③ 送り状番号やバーコードが出たら「貯めて次へ」\n④ 貯まったらまとめて印刷','guide');
        button('全ページを読み込む',()=>readPages(true),'primary');
        button('このページのみ',()=>readPages(false),'sub');
        node('div','ページ送りを確認できない場合は「このページのみ」。','fine');
      } else {
        stats();
        const current=act();
        const tabs=node('div','','tabs');
        if(current || seven) button('今の注文',()=>{review='';info='';render();},!review?'selected':'',tabs);
        button('候補一覧',()=>{review='list';info='';render();},review==='list'||(!current&&!seven&&!review)?'selected':'',tabs);
        button('貯めたラベル',()=>{review='labels';info='';render();},review==='labels'?'selected':'',tabs);
        if(review==='labels') labelList();
        else if(seven && !review) sevenPage();
        else if(current && !review) {
          const index=session.rows.indexOf(current);
          node('b',(index+1)+' / '+session.rows.length+'　注文 …'+current.id.slice(-7)+'　'+statusOf(current),'title');
          if(!current.done) {
            actionsFor(current,panel);
            const controls=node('div','','actions');
            button('保留して次へ',async()=>{
              if (act()!==current) return;
              current.skip=true;draft=null;await save();await advance(current.id);
            },'sub',controls);
            if(stash.labels.some(l=>l.id===current.id)) button('この注文の全荷物を登録済み',async()=>{
              if(!confirm('この注文に未登録の荷物がないことを確認しましたか？')) return;
              await mutate(s=>s.labels.forEach(l=>{if(l.id===current.id) l.rest=false;}));
              current.done=true;current.skip=false;await save();await advance(current.id);
            },'sub',controls);
          } else {
            node('div','この注文のラベルは登録済みです。再申込しないでください。','hint');
            if(pending().length) button('未確認の先頭へ',()=>go(pending()[0]),'primary');
          }
        } else {
          if(p.order && !current) node('div','リストにない注文です。ここでは番号を取得しません。','warn');
          queueList();
        }
        const foot=node('div','','actions');
        if(p.order) button('注文一覧に戻る',toList,'sub',foot);
        else button('全ページを読み直す',()=>readPages(true),'sub',foot);
        button('作業を終了',async()=>{
          if (!confirm('このタブの作業リストを閉じます。貯めたラベルは残ります。公式の申込や注文は変更しません。')) return;
          session=null;draft=null;review='';info='';await save();render();
        },'sub',foot);
      }
      node('div','申込確定・発送通知は操作しません。引き渡し前に発送通知をしないでください。ラベルはこのブラウザの中だけに保存します（印刷済みは7日、未印刷は30日で自動で消えます）。','fine');
    }
    async function track() {
      const p=here(), onBarcode=!!p?.order && !!barcodeHead(), key=p ? p.shop+'/'+p.order+'/'+p.shipping+(onBarcode?'/seven':'') : '-';
      if(routeKey===key) {
        if(session && !latest() && !busy) {
          session=null;info='作業期限が切れました。一覧から読み直してください。貯めたラベルは残っています。';manualNo='';draft=null;
          try {await save();} catch{}render();
        }
        return;
      }
      if(scanning) scanning.stop=true;
      routeKey=key;seven=onBarcode;manualNo='';info='';review='';autoTries=0;autoPath='';touchedPath='';
      const previous=session;
      session=p ? readState(p.shop,store[KEY]) : null;
      if(!session || previous?.shop!==session?.shop || draft?.id!==p?.order || draft?.path!==p?.path) draft=null;
      if(stashShop!==(p?.shop||'')) {stash=openStash(null);stashShop='';pick.clear();revokePreview();}
      try {await loadStash();await adoptOldLabels();} catch {info='貯めたラベルを読み込めませんでした。ページを開き直してください。';}
      if(routeKey!==key) return;
      folded=!seven && (!session || (!!p?.order && !act()));
      if(session && act() && session.focus && p.order!==session.focus) info='表示中の注文に合わせています。番号を照合してください。';
      render();
    }
    await track();
    setInterval(track,460);
    // 別のタブで貯めた・印刷した分を、戻ってきたときに反映する。入力中の注文画面は描き直さない。
    addEventListener('focus',async()=>{
      if(scanning || busy || !activeTabOK) return;
      const before=JSON.stringify(stash);
      try {await loadStash();} catch {return;}
      if(before!==JSON.stringify(stash) && !editing()) render();
    });
    // 元の画面が移ると別窓のボタンは動かなくなるので、次の操作を書いておく。
    addEventListener('pagehide',()=>{try {if(printView && !printView.closed) printView.document.getElementById('bar').textContent='印刷は Ctrl+P で。印刷後、メルカリShopsのパネルの「貯めたラベル」で「印刷できた」を押してください。';} catch {}});
    addEventListener('pageshow',async e=>{
      if(!e.persisted || !activeTabOK) return;
      try {store=await GM.getTab()||{};} catch {activeTabOK=false;store={};}
      routeKey='';session=null;draft=null;manualNo='';await track();
    });
  }

  const CSS = [
    ':host{all:initial!important;position:fixed!important;z-index:2147483624!important;left:var(--fc-left,auto)!important;top:var(--fc-top,auto)!important;right:var(--fc-right,18px)!important;bottom:var(--fc-bottom,82px)!important;max-width:calc(100vw - 24px)!important;color-scheme:light!important}',
    '*{box-sizing:border-box} [hidden]{display:none!important} .panel,.fab{box-shadow:0 8px 36px #06173045} .panel{font:13px/1.55 "Yu Gothic UI","Meiryo","Noto Sans CJK JP",sans-serif;width:min(377px,calc(100vw - 24px));background:#fff;color:#182637;border:1px solid #dde4ec;border-radius:16px;overflow:hidden}',
    'button,input{font:inherit;color:#203349} button{cursor:pointer;min-height:34px;border-radius:8px;border:1px solid #d6e0e7;background:white;padding:6px 10px;font-weight:600}button:hover:not(:disabled){background:#edf4f7}button:focus-visible,input:focus-visible{outline:3px solid #efab39;outline-offset:2px}button:disabled{opacity:.5;cursor:default}',
    '.fab,.primary{border:none;color:#fff;background:#086d60}.fab{border-radius:24px;padding:12px 17px;font:700 14px/1.4 "Yu Gothic UI",Meiryo,sans-serif}.primary{width:100%;padding:11px;font-size:14px}.fab:hover:not(:disabled),.primary:hover:not(:disabled){background:#05584d}',
    '.top,.between,.actions,.tabs,.stats{display:flex;align-items:center;gap:6px}.top,.between{justify-content:space-between}.top{padding:11px 15px;background:#132e40;color:#fff;font-size:15px;cursor:move}.top,.fab{user-select:none;touch-action:none}.close{background:#ffffff0e;color:#fff;border:1px solid #ffffff35;font-size:12px;min-height:30px}.close:hover:not(:disabled){background:#ffffff26}',
    '.body{padding:14px;display:grid;gap:11px;max-height:min(76vh,calc(100dvh - 160px));overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;scrollbar-width:thin}.body>*{min-width:0}.actions{flex-wrap:wrap}.sub{min-height:30px;font-size:12px}h3{font-size:17px;margin:0}.guide{font-weight:600;white-space:pre-line;line-height:2}',
    '.stats>div{display:grid;flex:1;text-align:center;border-right:1px solid #e3e9ec}.stats>div:last-child{border:none}.stats b{font-size:19px;font-variant-numeric:tabular-nums}.stats span,.fine{font-size:11.5px;color:#526270}.tabs{background:#f0f4f6;border-radius:9px;padding:3px}.tabs button{flex:1;border:none;background:transparent;font-size:12px}.tabs .selected{color:#075f56;background:white;box-shadow:0 1px 4px #223c5422}',
    '.hint,.notice,.warn,.progress{background:#edf6f8;padding:10px 12px;border-radius:9px}.notice,.warn{background:#fff3d9;color:#7a4104}.title{font-size:13px}.badge{white-space:nowrap;font-size:11px;background:#e9f6ef;color:#076655;padding:2px 7px;border-radius:5px}.warning{background:#fff3d9;color:#814708}.orders{max-height:37vh;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}.order{border-bottom:1px solid #e0e6ec;padding:10px 3px;display:grid;gap:5px}.product{font-size:13px}.slip{font-variant-numeric:tabular-nums;font-size:16px;background:#f2f4f7;font-weight:700;text-align:center;padding:9px;border-radius:8px}.ready{color:#065d50;background:#e5f6ee}.fields{display:grid;gap:8px}.field span{display:block;font-size:12px;font-weight:bold;margin-bottom:3px}.field input{background:white;padding:7px 8px;width:100%;border:1px solid #c2cfd8;border-radius:7px}.check{display:flex;gap:7px;align-items:flex-start;font-size:12px}.check input{flex:none;width:17px;height:17px;margin:2px 0;accent-color:#086d60}.between .check{font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;cursor:pointer}.badge.done{background:#eceff2;color:#526270}',
    '.sheetmap{display:grid;grid-template-columns:repeat(4,1fr);gap:3px;border:2px solid #132e40;border-radius:6px;padding:7px}.sheetmap b{grid-column:1/-1;text-align:center;font-size:13px}.sheetmap .cell{min-height:24px;padding:0;font-size:11.5px;font-weight:400;border:1px solid #a9b6c0;border-radius:3px;font-variant-numeric:tabular-nums}.sheetmap .used{background:#fbdcda;border-color:#e9a5a2}.sheetmap .start,.sheetmap .start:hover:not(:disabled){background:#d9302c;border-color:#d9302c;color:#fff;font-weight:700}.paper{font-size:12px;background:#fff8e1;border:1px solid #ffe082;border-radius:8px;padding:7px 10px}.paper summary{cursor:pointer;font-weight:600}',
    '.ask{display:grid;gap:8px;background:#fff3d9;border:1px solid #efc876;padding:11px 12px;border-radius:9px;color:#5e3503}.ask .yes{width:auto;flex:1}',
  ].join('\n');

  // 既存の40面用紙: A4、4列×10行、余白なし。紙端とスリットから内側の安全域に印字。
  const LABEL_CSS=[
    '@page{size:A4 portrait;margin:0} *{box-sizing:border-box} html,body{margin:0;padding:0;background:#edf1f4;color:#111;font-family:"Yu Gothic UI","Meiryo","Noto Sans CJK JP",sans-serif}',
    '.bar{position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:center;gap:20px;background:#163448;color:white;font-size:14px;padding:13px}.bar [hidden]{display:none}.bar button{background:#fff;border:none;border-radius:8px;padding:10px 16px;color:#113040;font-weight:bold;cursor:pointer}',
    '.sheet{position:relative;background:#fff;width:210mm;height:296.85mm;margin:8mm auto;break-after:page;box-shadow:0 4px 20px #25375433}.sheet:last-child{break-after:auto}',
    '.face{position:absolute;width:52.5mm;height:29.7mm;display:grid;grid-template-rows:5.5mm 8.7mm 5.9mm;align-content:center;justify-content:center;align-items:center;justify-items:center;row-gap:.45mm;outline:1px dashed #dde4e8;outline-offset:-1px;padding:0 4.4mm;text-align:center}',
    '.way{font-family:Consolas,"Liberation Mono",monospace;font-size:13.6pt;font-weight:700;white-space:nowrap;letter-spacing:-.25pt;line-height:1.1}',
    '.name,.who{width:43.5mm;overflow-wrap:anywhere;word-break:break-all;line-height:1.16;white-space:normal}.name{font-weight:700;font-size:10pt;line-break:strict;word-break:normal;text-wrap:balance}.name span{display:inline-block;white-space:nowrap}.who{font-size:9pt;text-wrap:balance}',
    // セブン‐イレブン: 高さ22mmの中で、文字に使わない分をすべてバーコードに充てる。左右4.4mmは印字できない端と読み取りに要る余白。
    '.seven{display:flex;flex-direction:column;justify-content:center;align-items:center;padding:0 4.4mm}.seven .in{display:flex;flex-direction:column;align-items:center;gap:.3mm;width:43.7mm;height:22mm}',
    '.seven .bars{display:block;flex:1 1 0;min-height:0;width:43.7mm}.seven img.bars{object-fit:contain}.code{font:700 6.7pt/1.15 Consolas,"Liberation Mono",monospace;letter-spacing:-.1pt;white-space:nowrap}',
    '.item{width:43.7mm;font-weight:700;font-size:8pt;line-height:1.15;overflow-wrap:anywhere;line-break:strict;text-wrap:balance}.item span{display:inline-block;white-space:nowrap}.meta{display:flex;justify-content:center;gap:1.6mm;width:43.7mm;font-size:6pt;line-height:1.2;white-space:nowrap}.meta .n{overflow:hidden;text-overflow:ellipsis}.meta .many{font-weight:700;font-size:7.5pt;line-height:1}',
    '@media print{html,body{width:210mm;background:white}.bar{display:none}.sheet{margin:0;box-shadow:none}.face{outline:none}}'
  ].join('\n');
  function setTextFit(el, from, to, maxH) {
    for(let f=from;f>=to;f-=.5) {
      el.style.fontSize=f+'pt';
      if (el.getBoundingClientRect().height<=maxH*96/25.4 && el.scrollWidth<=el.clientWidth+1) return true;
    }
    return false;
  }
  // 商品名とサイズの語を優先して折り返す。単独の「ズ」や「ル」だけを次行にしない。
  function keepWords(doc,el,text) {
    const tokens=text.split(/\s+/);
    if(tokens.length<2) return;
    el.replaceChildren();
    tokens.forEach((word,i)=>{
      if(i) el.append(' ');
      if([...word].length>12) {el.append(word);return;}
      const part=doc.createElement('span');part.textContent=word;el.append(part);
    });
  }
  function createSevenFace(doc,wrap,item) {
    const el=doc.createElement('div');el.className='face seven';wrap.append(el);
    const box=doc.createElement('div');box.className='in';el.append(box);
    function part(tag,cl,t,root=box) {const x=doc.createElement(tag);x.className=cl;if(t) x.textContent=t;root.append(x);return x;}
    if(item.bars) {
      const NS='http://www.w3.org/2000/svg', svg=doc.createElementNS(NS,'svg'), path=doc.createElementNS(NS,'path');
      let x=0, d='';
      [...item.bars].forEach((w,i)=>{if(i%2===0) d+='M'+x+' 0h'+w+'v1h-'+w+'z';x+=Number(w);});
      svg.setAttribute('class','bars');svg.setAttribute('viewBox','0 0 '+x+' 1');svg.setAttribute('preserveAspectRatio','none');
      path.setAttribute('d',d);svg.append(path);box.append(svg);
      part('div','code',splitCode(item.no));
    } else part('img','bars').src=item.img;
    const name=part('div','item',item.product), meta=part('div','meta');
    if(item.qty) part('span',item.qty>1?'many':'','×'+item.qty,meta);
    if(item.nick) part('span','n',item.nick,meta);
    if(item.receipt) part('span','','受付 '+item.receipt,meta);
    // 1行に収まる大きさを優先し、だめなら2行。それでも入らなければ短くしてもらう。
    let ok=setTextFit(name,8,6.5,3.4);
    if(!ok) {keepWords(doc,name,item.product);ok=setTextFit(name,7,6,5.8);}
    if(!ok) {name.textContent=item.product;ok=setTextFit(name,7,6,5.8);}
    return {el,ok};
  }
  function createFace(doc,wrap,item) {
    if(isSeven(item)) return createSevenFace(doc,wrap,item);
    const el=doc.createElement('div');el.className='face';wrap.append(el);
    function part(cl,t) {const x=doc.createElement('div');x.className=cl;x.textContent=t;el.append(x);return x;}
    const way=part('way',disp(item.no)), name=part('name',item.product), who=part('who',item.nick);
    keepWords(doc,name,item.product);
    let nameFits=setTextFit(name,10,7.5,8.7);
    if (!nameFits) {name.textContent=item.product;nameFits=setTextFit(name,10,7.5,8.7);}
    const ok=nameFits && setTextFit(who,9,7,5.9) &&
      way.getBoundingClientRect().width<44*96/25.4 && el.scrollHeight<=el.clientHeight+1;
    return {el,ok};
  }
  const fitsText = (product,nick) => fitsFace({product,nick,no:'000012345678'});
  function fitsFace(item) {
    const host=document.createElement('div');
    host.style.cssText='visibility:hidden;position:fixed;left:-5000px;top:0;pointer-events:none;';
    const shadow=host.attachShadow({mode:'closed'}), style=document.createElement('style');
    style.textContent=LABEL_CSS.replace(/@page\{[^}]+\}/g,'')+'\n.face{font-family:"Yu Gothic UI",Meiryo,"Noto Sans CJK JP",sans-serif;}';
    shadow.append(style);document.body.append(host);
    try{return createFace(document,shadow,item).ok;}
    finally{host.remove();}
  }
  function previewWindow(labels,start,onPrinted) {
    const win=window.open('about:blank','_blank');
    if (!win) throw Error('印刷プレビューを開けませんでした。ポップアップの許可を確認してください。');
    win.opener=null;
    const doc=win.document;doc.title='らくらく集荷・照合ラベル';doc.documentElement.lang='ja';
    const style=doc.createElement('style');style.textContent=LABEL_CSS;doc.head.append(style);
    const bar=doc.createElement('div');bar.className='bar';bar.id='bar';
    const count=grid(labels.length-1,start).page+1;
    const text=doc.createElement('span');bar.append(text);
    text.textContent=labels.length+'枚 ／ '+count+'ページ　 A4 縦・倍率100%・余白なし・ヘッダーとフッターなし';
    const print=doc.createElement('button');print.textContent='印刷する';bar.append(print);doc.body.append(bar);
    const done=doc.createElement('button');done.textContent='印刷できた（'+labels.length+'枚を印刷済みにする）';done.hidden=true;bar.append(done);
    const sheets=[];
    for(let i=0;i<count;i++) {
      const s=doc.createElement('div');s.className='sheet';sheets.push(s);doc.body.append(s);
    }
    for (const [index,item] of labels.entries()) {
      const {page,col,row}=grid(index,start);
      const {el,ok}=createFace(doc,sheets[page],item);
      el.style.left=col*52.5+'mm';el.style.top=row*29.7+'mm';
      if(!ok){win.close();throw Error((index+1)+'枚目が枠に収まりません。商品名などを短くしてください。');}
    }
    print.addEventListener('click',e=>{if(e.isTrusted) win.print();});
    // 印刷画面はキャンセルでも閉じるので、印刷できたかは本人に聞く。Ctrl+Pで印刷したときも同じ。
    win.addEventListener('afterprint',()=>{text.textContent='用紙に印刷できましたか？ できていなければ、もう一度「印刷する」を押してください。';done.hidden=false;});
    done.addEventListener('click',e=>{if(e.isTrusted) onPrinted().catch(err=>{text.textContent=err?.message||'記録できませんでした。';});});
    return win;
  }
  // Node.jsの単体試験から純粋な処理だけを使う（ブラウザでは無効）
  if (typeof module!=='undefined' && module.exports) {module.exports={CODE128,decode128,scanBarcode,openStash,settlePrint,nextPosition,allStashed,duplicate,grid,STASH_DAYS:{printed:KEEP_PRINTED/DAY,waiting:KEEP_WAITING/DAY}};return;}
  boot().catch(()=>{console.warn('らくらく集荷：初期化できません。注文一覧から開き直してください。');});
})();
