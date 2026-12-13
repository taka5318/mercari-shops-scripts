'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'inventory.user.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const requests = [];
  const writes = [];
  const context = {
    document: {},
    URLSearchParams,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    GM_getValue: (_key, fallback) => fallback,
    GM_setValue: (key, value) => writes.push({ key, value }),
    GM_xmlhttpRequest: req => requests.push(req),
  };
  // Isolate the real queues and deferred GM callbacks from UI construction.
  const entry = 'buildUi();';
  const hooks = 'globalThis.app = { state, queueLookup, queueHistory, clearGas };';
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
