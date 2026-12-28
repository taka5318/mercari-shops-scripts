// らくらく集荷・40面ラベルの通し試験（Playwright）。架空の注文・番号だけを使い、実サイトへは接続しない。
//   node test/rakuraku-e2e.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');

const ORIGIN = 'https://mercari-shops.com', LIST = '/seller/shops/TESTSHOP/orders';
const SCRIPT = fs.readFileSync(path.join(__dirname, '../mercari-rakuraku-pickup-label.user.js'), 'utf8');
const id = n => 'TESTORDER' + String(n).padStart(13, '0');
const slip = n => '4' + String(12345678900 + n);
const show = n => slip(n).replace(/(\d{4})(\d{4})(\d{4})/, '$1-$2-$3');
const ORDERS = [1, 2, 3, 4].map(n => ({ n, id: id(n), name: '【新品未開封】メロジョイ 試験ぬいぐるみ ' + 'ABCD'[n - 1], nick: '試験購入者' + n, qty: n === 4 ? 2 : 1 }));

function listPage(orders) {
  const rows = orders.map(o => `<tr><td><a href="${LIST}/${o.id}">${o.id}</a></td><td>発送待ち</td><td>${o.nick}</td>
    <td><img alt="${o.name}" width="10" height="10"><p>${o.name}</p><p>合計数量: ${o.qty}</p></td><td>配送手続き待ち</td><td>らくらくメルカリ便</td></tr>`).join('');
  return `<main><table><thead><tr>${['注文番号', 'ステータス', '購入者', '注文商品', '発送状況', '配送方法'].map(t => `<th>${t}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>
    <button aria-label="Previous page" disabled>前</button><button aria-label="Next page" disabled>次</button></main>`;
}
// 分割した荷物ごとの配送手続き画面（依頼済み）
const shippingPage = (o, no) => `<main><div><p>注文番号</p><div><p>${o.id}</p><button>Copy</button></div></div>
  <h2>らくらくメルカリ便</h2><p>集荷予定日</p><div><p>送り状番号</p><p>${show(no)}</p></div></main>`;
// 公式の流れ：発送方法 → サイズ・日時 → 依頼 → 送り状番号
function orderPage(o, pickupText) {
  return `<main><div><p>注文番号</p><div><p>${o.id}</p><button>Copy</button></div></div>
    <ul><li><img alt="${o.name}" width="10" height="10"><p>${o.name}</p><p>数量: ${o.qty}</p></li></ul>
    <h2>らくらくメルカリ便</h2><div id="step"><button id="choose">集荷サービスを依頼する</button></div></main>
    <script>
      const step=document.getElementById('step');
      document.getElementById('choose').onclick=()=>{
        step.innerHTML='<label>商品サイズ<select id="size"><option value="">選択してください</option><option value="c">宅急便コンパクト</option><option value="60">60サイズ</option></select></label>'
          +'<label>集荷希望日<select id="date"><option value="">選択してください</option></select></label>'
          +'<label>希望時間帯<select id="time"><option value="">選択してください</option></select></label><button id="ask">集荷を依頼する</button>';
        setTimeout(()=>{ if(!document.getElementById("date")) return; // 選択肢は遅れて入る
          for(const [v,t] of [['d1','12月29日(火)'],['d2','12月30日(水)']]) date.add(new Option(t,v));
          for(const [v,t] of [['am','午前中'],['pm','14時〜16時']]) time.add(new Option(t,v));
        },1200);
        document.getElementById('ask').onclick=()=>{ step.innerHTML='<p>${pickupText}</p><div><p>送り状番号</p><p>${show(o.n)}</p></div>'; };
      };
    </script>`;
}
const GM_STUB = `
  { const native=Element.prototype.attachShadow; Element.prototype.attachShadow=function(o){return native.call(this,{...o,mode:'open'});}; }
  window.GM={
    getTab:async()=>JSON.parse(sessionStorage.getItem('__tab')||'{}'), saveTab:async v=>sessionStorage.setItem('__tab',JSON.stringify(v)),
    getValue:async(k,d)=>{const v=localStorage.getItem('__gm:'+k);return v===null?d:JSON.parse(v);}, setValue:async(k,v)=>localStorage.setItem('__gm:'+k,JSON.stringify(v)),
  };`;

async function open(context, opt = {}) {
  await context.addInitScript(GM_STUB);
  await context.addInitScript(`if(location.origin==='${ORIGIN}') addEventListener('DOMContentLoaded',()=>{${SCRIPT}\n});`);
  await context.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.origin !== ORIGIN) return route.abort();
    const m = u.pathname.match(/\/orders\/([A-Za-z0-9]+)/);
    const o = m && ORDERS.find(x => x.id === m[1]);
    const part = u.pathname.match(/\/shippings\/(\d+)/);
    const body = part ? shippingPage(o, 50 + Number(part[1])) : o ? orderPage(o, opt.pickupText || '集荷予定日') : listPage(ORDERS);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8"><title>試験</title>' + body });
  });
  const page = await context.newPage();
  page.on('pageerror', e => { throw e; });
  return page;
}

async function main() {
  const browser = await chromium.launch();
  const shots = process.env.SHOTS;
  const newContext = () => browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const stashOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('__gm:rakurakuLabelStashV1:TESTSHOP')));
  const step = async (name, fn) => { await fn(); console.log('ok  ' + name); };
  const context = await newContext();
  const page = await open(context);
  const panel = page.locator('#rakuraku-tab-40');
  const btn = name => panel.getByRole('button', { name });
  const shot = async (p, name) => { if (shots) await p.screenshot({ path: path.join(shots, name + '.png') }); };
  // selectOption は本人の操作（isTrusted）にならないので、キーボードで選ぶ
  const choose = async (p, sel, value) => {
    await p.focus(sel);
    for (let i = 0; i < 5 && await p.inputValue(sel) !== value; i++) await p.keyboard.press(value === 'am' ? 'ArrowUp' : 'ArrowDown');
    assert.equal(await p.inputValue(sel), value);
  };
  const ask = async () => { await choose(page, '#size', 'c'); await page.click('#ask'); };

  await step('一覧を読み込み、最初の注文を開く', async () => {
    await page.goto(ORIGIN + LIST);
    await btn(/40面を開く/).click();
    await shot(page, '1-start');
    await btn('全ページを読み込む').click();
    await btn(/未確認の先頭/).click({ timeout: 15000 });
    await page.waitForURL('**/' + ORDERS[0].id);
  });
  await step('「集荷サービスを依頼する」を案内し、選んだ集荷日時を覚える', async () => {
    await panel.getByText('公式画面で「集荷サービスを依頼する」を選んでください。').waitFor();
    await page.click('#choose');
    await page.waitForFunction(() => document.querySelector('#date')?.options.length > 1);
    assert.equal(await btn('貯めて次へ').isDisabled(), true, '番号が出る前は貯められない');
    await choose(page, '#date', 'd2'); await choose(page, '#time', 'pm');
    await panel.getByText('集荷日時を覚えました：12月30日(水) 14時〜16時').waitFor();
  });
  await step('番号が出たらボタン1回で貯めて次の注文へ', async () => {
    await ask();
    await panel.getByText('送り状番号 ' + show(1)).waitFor();
    assert.equal(await panel.locator('input[type=checkbox]:visible').count(), 0, '確認のチェックは要らない');
    await shot(page, '2-stash');
    await btn('貯めて次へ').click();
    await page.waitForURL('**/' + ORDERS[1].id);
    const s = await stashOf(page);
    assert.deepEqual(s.labels.map(l => [l.no, l.product, l.nick, l.printed]), [[slip(1), '試験ぬいぐるみ A', '試験購入者1', 0]]);
  });
  await step('2件目は集荷日時が自動で入り、サイズと申込には触らない', async () => {
    await page.click('#choose');
    await page.waitForFunction(() => document.querySelector('#date')?.value === 'd2' && document.querySelector('#time')?.value === 'pm', null, { timeout: 12000 });
    await panel.getByText('集荷日時を入れました').waitFor();
    assert.equal(await page.inputValue('#size'), '');
    assert.equal(await page.locator('#ask').count(), 1, '依頼ボタンは押していない');
    await shot(page, '3-autoslot');
    await choose(page, '#time', 'am'); // 自分で選び直したら上書きしない
    await page.waitForTimeout(2500);
    assert.equal(await page.inputValue('#time'), 'am');
    await ask();
    await btn('貯めて次へ').click({ timeout: 5000 });
    await page.waitForURL('**/' + ORDERS[2].id);
  });
  await step('一覧を読み直しても、新しいタブでも、貯めたラベルは残る', async () => {
    await btn('注文一覧に戻る').click();
    await page.waitForURL('**' + LIST);
    await btn('全ページを読み直す').click();
    await btn(/未確認の先頭/).waitFor({ timeout: 15000 });
    assert.equal(await panel.locator('.badge', { hasText: '登録済' }).count(), 2);
    const other = await context.newPage();
    await other.goto(ORIGIN + LIST);
    await other.locator('#rakuraku-tab-40').getByRole('button', { name: /40面を開く/ }).click();
    await other.locator('#rakuraku-tab-40').getByRole('button', { name: '貯めたラベルを見る・印刷（未印刷 2枚）' }).waitFor();
    await other.close();
  });

  const print = async (start, count) => {
    if (start) await panel.locator('input[type=number]').fill(String(start));
    const [win] = await Promise.all([context.waitForEvent('page'), btn(count + '枚をまとめて印刷').click()]);
    await win.locator('.face').first().waitFor();
    return win;
  };
  await step('39番目の面からまとめて印刷し、印刷済みと次の開始位置を記録する', async () => {
    await btn('貯めたラベル').click();
    await shot(page, '4-labels');
    const win = await print(39, 2);
    assert.deepEqual(await win.locator('.way').allTextContents(), [show(1), show(2)]);
    assert.deepEqual(await win.locator('.face').evaluateAll(a => a.map(x => [x.style.left, x.style.top])), [['105mm', '267.3mm'], ['157.5mm', '267.3mm']]);
    assert.equal(await win.getByRole('button', { name: /印刷できた/ }).isVisible(), false);
    await win.evaluate(() => dispatchEvent(new Event('afterprint')));
    await shot(win, '5-preview');
    await Promise.all([win.waitForEvent('close'), win.getByRole('button', { name: '印刷できた（2枚を印刷済みにする）' }).click()]);
    await panel.getByText('2枚を印刷済みにしました。次は1番目の面から').waitFor();
    const s = await stashOf(page);
    assert.equal(s.position, 1); assert.equal(s.last, null); assert.ok(s.labels.every(l => l.printed > 0));
    await btn('印刷するラベルを選ぶ').waitFor();
  });
  await step('印刷に失敗したときは未印刷のまま・同じ位置。選んだ分だけ刷り直せる', async () => {
    await panel.getByRole('checkbox', { name: show(2) }).check();
    const win = await print(5, 1);
    await win.close();
    await btn('印刷していない').click();
    await btn('印刷していない').waitFor({ state: 'detached' });
    let s = await stashOf(page);
    assert.equal(s.position, 5); assert.equal(s.last, null);
    const again = await print(0, 1);
    assert.deepEqual(await again.locator('.way').allTextContents(), [show(2)]);
    await btn('印刷できた').click();
    await panel.getByText('次は6番目の面から').waitFor();
    assert.equal(again.isClosed(), true);
  });
  await step('ラベルを外すと、その注文は保留に戻る', async () => {
    page.once('dialog', d => d.accept());
    await btn('ラベルを外す').first().click();
    await panel.getByText(show(1)).waitFor({ state: 'detached' });
    await btn('候補一覧').click();
    assert.equal(await panel.locator('.badge', { hasText: '保留' }).count(), 1);
    assert.equal((await stashOf(page)).labels.length, 1);
  });
  await context.close();

  await step('依頼完了の表示がない画面では、チェックを1つ入れるまで貯められない', async () => {
    const c = await newContext(), p = await open(c, { pickupText: 'お問い合わせ' }), h = p.locator('#rakuraku-tab-40');
    await p.goto(ORIGIN + LIST);
    await h.getByRole('button', { name: /40面を開く/ }).click();
    await h.getByRole('button', { name: 'このページのみ' }).click();
    await h.getByRole('button', { name: /未確認の先頭/ }).click({ timeout: 15000 });
    await p.click('#choose'); await p.click('#ask');
    await h.getByText('送り状番号 ' + show(1)).waitFor();
    assert.equal(await h.getByRole('button', { name: '貯めて次へ' }).isDisabled(), true);
    await h.getByRole('checkbox', { name: /集荷の依頼は完了/ }).check();
    await h.getByRole('button', { name: '貯めて次へ' }).click();
    await p.waitForURL('**/' + ORDERS[1].id);
    await c.close();
  });
  await step('1注文を2つの荷物に分けると、2枚目を貯めるまで登録済みにならない', async () => {
    const c = await newContext(), p = await open(c), h = p.locator('#rakuraku-tab-40'), order = LIST + '/' + ORDERS[3].id;
    await p.goto(ORIGIN + LIST);
    await h.getByRole('button', { name: /40面を開く/ }).click();
    await h.getByRole('button', { name: 'このページのみ' }).click();
    await h.getByRole('button', { name: '注文を開く' }).nth(3).click({ timeout: 15000 });
    await p.waitForURL('**/' + ORDERS[3].id);
    const add = async (part, product, more, label) => {
      await p.goto(ORIGIN + order + '/shippings/' + part);
      await h.getByText('送り状番号 ' + show(50 + part)).waitFor();
      assert.equal(await h.getByLabel('今回の荷物の商品').inputValue(), '', '分割時は商品名を自動で入れない');
      await h.getByLabel('今回の荷物の商品').fill(product);
      if (more) await h.getByRole('checkbox', { name: /別の荷物もある/ }).check();
      await h.getByRole('button', { name: label }).click();
    };
    await add(1, '試験ぬいぐるみ D 1個目', true, 'この1枚を貯めて続ける');
    await h.getByText('1枚貯めました').waitFor();
    assert.deepEqual((await stashOf(p)).labels.map(l => l.rest), [true]);
    await h.getByText('残り確認').waitFor();
    await add(2, '試験ぬいぐるみ D 2個目', false, '貯めて次へ');
    await p.waitForURL('**/' + ORDERS[0].id);
    assert.deepEqual((await stashOf(p)).labels.map(l => [l.no, l.shipping, l.rest]), [[slip(51), '1', false], [slip(52), '2', false]]);
    await h.getByRole('button', { name: '候補一覧' }).click();
    assert.equal(await h.locator('.badge', { hasText: '登録済' }).count(), 1);
    await c.close();
  });
  await step('v1.1.1のタブに残っていたラベルを引き継ぐ', async () => {
    const c = await newContext(), p = await open(c);
    await c.addInitScript(o => { if (!sessionStorage.getItem('__tab')) sessionStorage.setItem('__tab', JSON.stringify({ rakurakuPickupTabV1: o })); }, {
      shop: 'TESTSHOP', at: Date.now(), rows: [{ id: 'order_' + ORDERS[0].id, path: LIST + '/' + ORDERS[0].id, mode: 'new', product: '試験', nick: '購入者', qty: 1, multi: false, done: true }],
      labels: [{ id: 'order_' + ORDERS[0].id, shipping: '', no: slip(1), product: '試験', nick: '購入者', printed: false }],
      excluded: {}, dup: 0, pages: 1, count: 1, complete: true, list: LIST, position: 1, slot: null, focus: '', last: '' });
    await p.goto(ORIGIN + LIST);
    await p.locator('#rakuraku-tab-40').getByRole('button', { name: '貯めたラベル' }).click();
    await p.locator('#rakuraku-tab-40').getByRole('button', { name: '1枚をまとめて印刷' }).waitFor();
    assert.deepEqual((await stashOf(p)).labels.map(l => l.no), [slip(1)]);
    await c.close();
  });
  await browser.close();
}
module.exports = { open, ORDERS, LIST, ORIGIN, slip };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
