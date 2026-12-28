// らくらく集荷・40面ラベル：貯めたラベルの純粋な処理の単体試験（架空の番号）。
//   node --test test/rakuraku-labels.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../mercari-rakuraku-pickup-label.user.js');

const DAY = 24 * 60 * 60 * 1000, NOW = Date.UTC(2026, 11, 28);
const label = (n, extra = {}) => ({ id: 'order_T' + n, shipping: '', path: '', no: '4123456789' + String(n).padStart(2, '0'), product: '試験商品', nick: '購入者', at: NOW, printed: 0, rest: false, ...extra });

test('保存値が無い・壊れているときは空で始まる', () => {
  for (const raw of [null, undefined, 'x', { labels: 'x', position: 0, last: {} }, { labels: [null, { id: 'a', no: '123' }], position: 41 }])
    assert.deepEqual(core.openStash(raw, NOW), { labels: [], position: 1, last: null });
});

test('印刷済みは7日、未印刷は30日で消える', () => {
  const keep = (at, printed) => core.openStash({ labels: [label(1, { at, printed })] }, NOW).labels.length;
  assert.equal(keep(NOW - 29 * DAY, 0), 1);
  assert.equal(keep(NOW - 31 * DAY, 0), 0);
  assert.equal(keep(NOW - 20 * DAY, NOW - 6 * DAY), 1);
  assert.equal(keep(NOW - 20 * DAY, NOW - 8 * DAY), 0);
});

test('印刷できたら印刷済みにし、開始位置を使った分だけ進める', () => {
  const s = core.openStash({ labels: [label(1), label(2), label(3)], position: 38, last: { nos: [label(1).no, label(2).no], start: 38 } }, NOW);
  core.settlePrint(s, true, NOW);
  assert.deepEqual(s.labels.map(l => l.printed), [NOW, NOW, 0]);
  assert.equal(s.position, 40);
  assert.equal(s.last, null);
  core.settlePrint(s, true, NOW); // 2回押しても進まない
  assert.equal(s.position, 40);
});

test('印刷していないときは何も進めない', () => {
  const s = core.openStash({ labels: [label(1)], position: 5, last: { nos: [label(1).no], start: 5 } }, NOW);
  core.settlePrint(s, false, NOW);
  assert.deepEqual([s.labels[0].printed, s.position, s.last], [0, 5, null]);
});

test('次の開始位置は用紙の終わりで1に戻る', () => {
  assert.deepEqual([[1, 1], [1, 40], [40, 1], [39, 3], [6, 80]].map(a => core.nextPosition(...a)), [2, 1, 1, 2, 6]);
  assert.deepEqual(core.grid(1, 40), { page: 1, col: 0, row: 0 });
});

test('番号と配送手続きの二重登録を断り、分割の途中は未完了とみなす', () => {
  const labels = [label(1, { shipping: 's1', rest: true })];
  assert.match(core.duplicate(labels, 'order_T9', '', label(1).no), /すでに貯めて/);
  assert.match(core.duplicate(labels, 'order_T1', 's1', label(2).no), /登録済み/);
  assert.equal(core.duplicate(labels, 'order_T1', 's2', label(2).no), '');
  assert.equal(core.allStashed(labels, 'order_T1'), false);
  assert.equal(core.allStashed([label(1)], 'order_T1'), true);
  assert.equal(core.allStashed([], 'order_T1'), false);
});
