'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'inventory.user.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(stored = {}) {
  const requests = [];
  const writes = [];
  const context = {
    document: {},
    URLSearchParams,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    GM_getValue: (key, fallback) => {
      if (stored[key] instanceof Error) throw stored[key];
      return key in stored ? stored[key] : fallback;
    },
    GM_setValue: (key, value) => writes.push({ key, value }),
    GM_xmlhttpRequest: req => requests.push(req),
  };
  // Isolate the real queues and deferred GM callbacks from UI construction.
  const entry = 'buildUi();';
  const hooks = 'globalThis.app = { state, queueLookup, queueHistory, clearGas, fetchAllMissing, pendingSyncCount };';
  assert.equal(source.split(entry).length, 2);
  vm.runInNewContext(source.replace(entry, hooks), context);
  const app = context.app;
  app.state.gasUrl = 'https://example.invalid/lookup';

  function add(id, jan) {
    const item = { id, jan, name: '', asin: '', lookupStatus: 'none', historyStatus: 'none' };
    app.state.items.push(item);
    return item;
  }
  function pending(action) {
    return requests.filter(req => new URL(req.url).searchParams.get('action') === action);
  }
  function reply(req, body) {
    assert.ok(req, 'an outbound request is pending');
    req.onload({ status: 200, responseText: JSON.stringify({ ok: true, ...body }) });
  }
  return { app, add, writes, pending, reply };
}

test('editing the JAN while both requests run discards old results and fetches the new JAN', async () => {
  const { app, add, pending, reply } = fixture();
  const row = add(1, '4900000000009');
  app.queueLookup(row);
  app.queueHistory(row);
  row.jan = '4900000000016';
  row.lookupStatus = row.historyStatus = 'none';
  app.queueLookup(row);
  app.queueHistory(row);
  reply(pending('keepa')[0], { data: { products: [{ asin: 'OLD', title: 'Old product' }] } });
  reply(pending('history')[0], { candidates: [{ date: '2020-01-01', price: 10 }] });
  await settle();

  assert.equal(row.name, '');
  assert.equal(row.historyCandidates, undefined);
  assert.equal(new URL(pending('keepa')[1].url).searchParams.get('code'), row.jan);
  assert.equal(new URL(pending('history')[1].url).searchParams.get('jan'), row.jan);
  reply(pending('keepa')[1], { data: { products: [{ asin: 'NEW', title: 'New product' }] } });
  reply(pending('history')[1], { candidates: [] });
  await settle();
  const enrichedRequest = pending('history')[2];
  assert.equal(new URL(enrichedRequest.url).searchParams.get('asin'), 'NEW');
  reply(enrichedRequest, { candidates: [{ date: '2026-01-01', price: 100 }] });
  await settle();
  assert.equal(row.name, 'New product');
  assert.equal(row.lookupStatus, 'ok');
  assert.equal(row.historyCandidates[0].price, 100);
  assert.equal(row.historyStatus, 'ok');
});

test('lots sharing an identity use one history request while manual refresh bypasses the cache', async () => {
  const { app, add, pending, reply } = fixture();
  const first = add(1, '4900000000009');
  const second = add(2, first.jan);
  app.queueHistory(first);
  app.queueHistory(second);
  app.queueHistory(second);
  reply(pending('history')[0], { candidates: [] });
  await settle();
  assert.equal(pending('history').length, 1);
  assert.equal(first.historyStatus, 'ok');
  assert.equal(second.historyStatus, 'ok');
  app.queueHistory(second, true);
  assert.equal(pending('history').length, 2);
  reply(pending('history')[1], { candidates: [] });
  await settle();
});

test('a queued lot with the same JAN reuses the first product result', async () => {
  const { app, add, pending, reply, writes } = fixture();
  const first = add(1, '4900000000009');
  const second = add(2, first.jan);
  app.queueLookup(first);
  app.queueLookup(second);
  app.queueLookup(second);
  reply(pending('keepa')[0], { data: { products: [{ asin: 'BOOK', title: 'Book' }] } });
  await settle();
  assert.equal(pending('keepa').length, 1);
  assert.equal(second.name, 'Book');
  assert.equal(second.asin, 'BOOK');
  assert.equal(second.lookupStatus, 'ok');
  assert.equal(writes.filter(write => write.key === 'inv.janCache.v1').length, 1);
  reply(pending('history')[0], { candidates: [] });
  await settle();
});

test('disconnecting and reconnecting rejects late results, errors and legacy fallbacks', async () => {
  const { app, add, pending, reply } = fixture();
  const row = add(1, '4900000000009');
  app.queueLookup(row);
  app.queueHistory(row);
  app.clearGas();
  app.state.gasUrl = 'https://example.invalid/second';
  app.queueHistory(row);
  app.queueLookup(row);
  reply(pending('history')[0], {});
  pending('keepa')[0].onerror();
  await settle();
  assert.equal(pending('sku').length, 0);
  assert.equal(row.lookupStatus, 'pending');
  assert.equal(row.historyStatus, 'pending');
  assert.equal(app.state.lookupJob.id, 1);
  assert.equal(app.state.historyJob.id, 1);
  reply(pending('history')[1], { candidates: [] });
  reply(pending('keepa')[1], { data: { products: [] } });
  await settle();
  assert.equal(new URL(pending('janname')[0].url).pathname, '/second');
  reply(pending('janname')[0], {});
  await settle();
  assert.equal(row.lookupStatus, 'failed');
  assert.equal(row.historyStatus, 'ok');
});

test('bulk JAN cache hits write inventory once and do not rewrite the cache', async () => {
  const { app, add, pending, writes } = fixture();
  app.state.cache['4900000000009'] = { name: 'Book', asin: 'BOOK' };
  for (let id = 1; id <= 100; id++) app.queueLookup(add(id, '4900000000009'));
  await settle();
  assert.equal(pending('keepa').length, 0);
  assert.deepEqual(writes.map(write => write.key), ['inv.items.v1']);
  assert.equal(app.state.items[99].lookupStatus, 'ok');
});

test('Keepa asks only for the title and ASIN (no buybox, rating, stats or price history)', async () => {
  const { app, add, pending, reply } = fixture();
  app.queueLookup(add(1, '4900000000009'));
  const params = new URL(pending('keepa')[0].url).searchParams;
  assert.deepEqual([...params.keys()].sort(), ['action', 'code', 'domain', 'history']);
  assert.equal(params.get('history'), '0');
  reply(pending('keepa')[0], { data: { products: [{ asin: 'BOOK', title: 'Book' }] } });
  await settle();
});

test('automatic lookups only fill empty fields; a manual refresh replaces them', async () => {
  const { app, add, pending, reply } = fixture();
  const row = add(1, '4900000000009');
  row.name = 'Typed by hand';
  app.queueLookup(row);
  reply(pending('keepa')[0], { data: { products: [{ asin: 'BOOK', title: 'Keepa title' }] } });
  await settle();
  assert.equal(row.name, 'Typed by hand');
  assert.equal(row.asin, 'BOOK');
  // The cache keeps what the lookup found: a kept name may be typed or left over from another JAN.
  assert.equal(app.state.cache[row.jan].name, 'Keepa title');
  assert.equal(app.state.cache[row.jan].asin, 'BOOK');
  app.queueLookup(row, { force: true });
  reply(pending('keepa')[1], { data: { products: [{ asin: 'BOOK', title: 'Keepa title' }] } });
  await settle();
  assert.equal(row.name, 'Keepa title');
});

test('a lookup without a title keeps the cached name of the same ASIN', async () => {
  const { app, add, pending, reply } = fixture();
  app.state.cache['4900000000009'] = { name: 'Book', asin: 'BOOK' };
  const row = add(1, '4900000000009');
  row.name = 'Book';
  row.asin = 'BOOK';
  app.queueLookup(row, { force: true });
  reply(pending('keepa')[0], { data: { products: [{ asin: 'BOOK', title: '' }] } });
  await settle();
  assert.equal(row.name, 'Book');
  assert.deepEqual(app.state.cache['4900000000009'], { name: 'Book', asin: 'BOOK' });
  reply(pending('history')[0], { candidates: [] });
  await settle();
});

test('name-only, multiple-candidate and not-found JANs are not queried again for new lots', async () => {
  const { app, add, pending, reply } = fixture();
  const nameOnly = add(1, '4900000000009');
  const many = add(2, '4900000000016');
  const missing = add(3, '4900000000023');
  app.queueLookup(nameOnly);
  app.queueLookup(many);
  app.queueLookup(missing);
  reply(pending('keepa')[0], { data: { products: [] } });
  await settle();
  reply(pending('janname')[0], { name: 'Name only' });
  await settle();
  reply(pending('keepa')[1], { data: { products: [{ asin: 'A1', title: 'One' }, { asin: 'A2', title: 'Two' }] } });
  await settle();
  reply(pending('keepa')[2], { data: { products: [] } });
  await settle();
  reply(pending('janname')[1], {});
  await settle();
  assert.equal(nameOnly.lookupStatus, 'ok');
  assert.equal(many.lookupStatus, 'candidates');
  assert.equal(missing.lookupStatus, 'failed');

  const lots = [add(4, nameOnly.jan), add(5, many.jan), add(6, missing.jan)];
  lots.forEach(row => app.queueLookup(row));
  await settle();
  assert.equal(pending('keepa').length, 3);
  assert.deepEqual(lots.map(row => [row.name, row.lookupStatus]),
    [['Name only', 'ok'], ['', 'candidates'], ['', 'failed']]);
  assert.equal(lots[1].candidates.length, 2);

  // The button asks again; an expired not-found result is asked again too.
  app.state.cache[missing.jan].at -= 2 * 24 * 3600 * 1000;
  app.queueLookup(add(7, missing.jan));
  assert.equal(pending('keepa').length, 4);
  app.fetchAllMissing(false);
  assert.equal(app.state.cache[nameOnly.jan], undefined);
  assert.equal(app.state.cache[missing.jan], undefined);
  assert.deepEqual([...app.state.lookupQueue.keys()], [1, 3, 4, 6]);
});

test('a confirmed name and ASIN stay cached when a later lookup finds nothing', async () => {
  const { app, add, pending, reply } = fixture();
  app.state.cache['4900000000009'] = { name: 'Book', asin: 'BOOK' };
  const row = add(1, '4900000000009');
  app.queueLookup(row, { force: true });
  reply(pending('keepa')[0], { data: { products: [] } });
  await settle();
  reply(pending('janname')[0], {});
  await settle();
  assert.deepEqual(app.state.cache['4900000000009'], { name: 'Book', asin: 'BOOK' });
});

test('unreadable inventory never turns into deletions on the spreadsheet', () => {
  const synced = JSON.stringify({ 1: { id: '1', name: 'A', quantity: 3 }, 2: { id: '2', name: 'B', quantity: 1 } });
  for (const broken of ['[{"id":1,', new Error('storage error')]) {
    const { app } = fixture({ 'inv.items.v1': broken, 'inv.sheetSynced.v1': synced });
    assert.equal(app.state.items.length, 0);
    assert.equal(app.pendingSyncCount(), 0);
  }
  // 自分で全部消したときは、これまでどおりスプシからも消す
  const { app } = fixture({ 'inv.items.v1': '[]', 'inv.sheetSynced.v1': synced });
  assert.equal(app.pendingSyncCount(), 2);
});
