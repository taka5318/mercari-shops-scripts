// 注文画面の宛先が見出しより後に表示される動きを、架空の宛先と本物のChrome（ヘッドレス）で確かめる。外部へは接続しない。
//   node --test test/shipping-loading.test.cjs   （CHROME=<path>／USERSCRIPT=<path> で差し替え可）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const chrome = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const code = fs.readFileSync(process.env.USERSCRIPT || path.join(__dirname, '../mercari_shops_shipping.user.js'), 'utf8');

const helpers = `
const root=document.querySelector('#app');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const buyer=(name,address)=>'<section><h2>購入者</h2><div><div><p>氏名</p></div><div><p>'+name+'</p></div></div><div><div><p>配送先住所</p></div><div><p>〒 100-0001</p><p>'+address+'</p></div></div></section>';
const A=buyer('試験 太郎','東京都千代田区千代田1-1'), B=buyer('試験 花子','東京都千代田区千代田2-2');
const item='<img alt="Mellojoy 試験商品">';
const go=id=>history.pushState({},'','/seller/shops/TEST/orders'+(id?'/'+id:''));
const snap=()=>{const r=document.querySelector('#fc-shops-clickpost')?.shadowRoot;return r?{n:document.querySelectorAll('#fc-shops-clickpost').length,rec:r.querySelector('.recipient').textContent,off:r.querySelector('button').disabled,item:r.querySelector('input').value,st:r.querySelector('.status').textContent}:null};
const type=v=>{document.querySelector('#fc-shops-clickpost').shadowRoot.querySelector('input').value=v};`;
const scenarios = {
  late: `await wait(1500);out.before=snap();root.innerHTML=A+item;await wait(1500);out.after=snap();`,
  lateProduct: `await wait(500);root.innerHTML=A;await wait(1500);type('衣類');root.insertAdjacentHTML('beforeend',item);await wait(1500);out.after=snap();`,
  ready: `await wait(300);out.after=snap();`,
  stale: `await wait(800);go('SECOND');await wait(2000);out.stale=snap();root.innerHTML=B+item;await wait(1500);out.after=snap();`,
  viaBlank: `await wait(800);go('SECOND');root.innerHTML='';await wait(1000);root.innerHTML=B+item;await wait(1500);out.after=snap();`,
  viaList: `await wait(800);go('');root.innerHTML='';await wait(1000);out.list=snap();go('SECOND');await wait(1000);root.innerHTML=B+item;await wait(1500);out.after=snap();`,
  sameUrlChange: `await wait(800);root.innerHTML=B+item;await wait(1500);out.after=snap();`,
  hostRemoved: `await wait(800);type('衣類');document.querySelector('#fc-shops-clickpost').remove();await wait(1000);out.after=snap();`,
};
const page = name => `<!doctype html><meta charset=utf-8><h1>注文</h1><main id=app>${/^late/.test(name) ? '' : '__A__'}</main><pre id=out></pre>
<script>${helpers}</script><script>if(root.textContent==='__A__')root.innerHTML=A+item;window.fetch=()=>Promise.reject(new Error('通信しない'));</script>
<script>(()=>{const s=new Map();const location={get hostname(){return 'mercari-shops.com'},get pathname(){return window.location.pathname},get hash(){return ''},get search(){return ''},get href(){return window.location.href}};
const GM_listValues=()=>[...s.keys()],GM_getValue=k=>s.get(k),GM_setValue=(k,v)=>s.set(k,v),GM_deleteValue=k=>s.delete(k),GM_openInTab=()=>null;
${code}
})();</script><script>(async()=>{const out={};try{${scenarios[name]}}catch(e){out.error=String(e)}document.querySelector('#out').textContent='RESULT'+encodeURIComponent(JSON.stringify(out))+'END'})()</script>`;

async function run(name) {
  const server = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }); r.end(page(name)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipping-test-'));
  try {
    const html = await new Promise((ok, ng) => execFile(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--user-data-dir=' + dir, '--virtual-time-budget=9000', '--dump-dom',
      `http://127.0.0.1:${server.address().port}/seller/shops/TEST/orders/FIRST`], { timeout: 40000, maxBuffer: 1e8, encoding: 'utf8' }, (e, o) => e ? ng(e) : ok(o)));
    const m = html.match(/RESULT([^<]*?)END<\/pre>/);
    assert.ok(m, '試験画面の結果が取れない');
    const out = JSON.parse(decodeURIComponent(m[1]));
    assert.equal(out.error, undefined);
    return out;
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
const opts = { skip: !fs.existsSync(chrome) && 'Chromeが無い', concurrency: 2 };
const good = (s, name) => { assert.equal(s.n, 1); assert.match(s.rec, new RegExp(name)); assert.equal(s.off, false, s.st); };

test('宛先の表示と取り違え防止', opts, async t => {
  const cases = [
    ['住所が見出しより後に出ても自動で読み込む', async () => { const o = await run('late'); assert.equal(o.before.off, true); good(o.after, '太郎'); assert.ok(o.after.item); }],
    ['商品名だけ後から出ても止まらず、手入力の内容品は残す', async () => { const o = await run('lateProduct'); good(o.after, '太郎'); assert.equal(o.after.item, '衣類'); }],
    ['最初からそろっていればそのまま使える', async () => good((await run('ready')).after, '太郎')],
    ['別の注文で前の宛先が残っている間は送れない', async () => { const o = await run('stale'); assert.equal(o.stale.off, true); assert.equal(o.after.off, true); }],
    ['別の注文でも宛先が一度消えてから出れば読み込む', async () => good((await run('viaBlank')).after, '花子')],
    ['一覧を経由して別の注文を開いても読み込む', async () => { const o = await run('viaList'); assert.equal(o.list, null); good(o.after, '花子'); }],
    ['同じ画面で宛先が別人に変わったら止める', async () => assert.equal((await run('sameUrlChange')).after.off, true)],
    ['画面側にパネルを消されても作り直し、手入力の内容品は残す', async () => { const o = await run('hostRemoved'); good(o.after, '太郎'); assert.equal(o.after.item, '衣類'); }],
  ];
  await Promise.all(cases.map(([n, f]) => t.test(n, f)));
});
