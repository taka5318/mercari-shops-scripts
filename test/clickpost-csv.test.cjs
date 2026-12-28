// クリックポストまとめ申込CSVと確認用CSVの単体テスト（架空データ）。
//   node --test test/clickpost-csv.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../mercari-clickpost-csv.user.js');

const order = (n, extra = {}) => ({ postal: '100-0001', name: '試験 太郎' + n, address: '東京都千代田区千代田1-1', item: '玩具',
  buyer: '購入者' + n, id: 'order_T' + n, products: ['試験商品 ×2'], quantity: 2, ...extra });

test('申込用CSVは公式の8列のまま（商品名・数量を混ぜない）', () => {
  const lines = core.buildCsvFiles([order(1)])[0].text.trimEnd().split('\r\n');
  assert.equal(lines[0], 'お届け先郵便番号,お届け先氏名,お届け先敬称,お届け先住所1行目,お届け先住所2行目,お届け先住所3行目,お届け先住所4行目,内容品');
  assert.equal(lines[1], '1000001,試験 太郎1,様,東京都千代田区千代田1-1,,,,玩具');
});

test('確認用CSVは申込用と同じ順番・同じ40件区切り', () => {
  const orders = Array.from({ length: 41 }, (_, i) => order(i + 1));
  const upload = core.buildCsvFiles(orders), check = core.buildCheckFiles(orders);
  assert.deepEqual(check.map(f => f.count), [40, 1]);
  const names = files => files.map(f => f.text.trimEnd().split('\r\n').slice(1).map(l => l.split(',')[1]));
  assert.deepEqual(names(check), names(upload));
  upload.forEach(f => f.text.trimEnd().split('\r\n').forEach(l => assert.equal(l.split(',').length, 8, '申込用は全行8列')));
  assert.equal(check[1].text, '\uFEFFNo,受取人,ニックネーム,商品名,数量,注文番号\r\n1,試験 太郎41,購入者41,試験商品 ×2,2,order_T41\r\n');
});

test('確認用CSVは絵文字・カンマ・引用符を残し、数式と未取得を安全に出す', () => {
  const line = o => core.buildCheckFiles([o])[0].text.split('\r\n')[1];
  assert.equal(line(order(1, { buyer: 'くま🧸', products: ['A,"B"\nC ×1'] })), '1,試験 太郎1,くま🧸,"A,""B"" C ×1",2,order_T1');
  assert.equal(line(order(1, { buyer: '=1+1' })), "1,試験 太郎1,'=1+1,試験商品 ×2,2,order_T1");
  assert.equal(line(order(1, { products: [], quantity: 0 })), '1,試験 太郎1,購入者1,(商品名未取得),不明,order_T1');
});

test('個数は orderProducts、無ければ shippingSegments から読む', () => {
  const A = { name: 'A', variant: { name: '赤' } }, B = { name: 'B' };
  const items = node => core.lineItemsFromNode(node);
  assert.deepEqual(items({ orderProducts: [{ ...A, quantity: 2 }, { ...B, quantity: 1 }] }), [{ label: 'A（赤）', quantity: 2 }, { label: 'B', quantity: 1 }]);
  const seg = items({ orderProducts: [A], shippingSegments: [{ orderProducts: [{ ...A, quantity: 3 }] }] });
  assert.deepEqual(seg, [{ label: 'A（赤）', quantity: 3 }]);
  assert.equal(core.totalQuantity(seg), 3);
  assert.equal(core.totalQuantity(items({ orderProducts: [{ ...A, quantity: 2 }, B] })), 0, '一部不明なら合計を出さない');
  assert.deepEqual(items(undefined), []);
});
