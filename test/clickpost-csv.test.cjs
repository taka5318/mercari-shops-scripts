// クリックポストまとめ申込CSVと確認用Excelの単体テスト（架空データ）。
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

test('確認用の表は申込用と同じ順番・同じ40件区切り', () => {
  const orders = Array.from({ length: 41 }, (_, i) => order(i + 1));
  const upload = core.buildCsvFiles(orders), check = core.buildCheckTables(orders);
  assert.deepEqual(check.map(f => f.count), [40, 1]);
  const uploadNames = upload.map(f => f.text.trimEnd().split('\r\n').slice(1).map(l => l.split(',')[1]));
  assert.deepEqual(check.map(f => f.rows.slice(1).map(r => r[1])), uploadNames);
  upload.forEach(f => f.text.trimEnd().split('\r\n').forEach(l => assert.equal(l.split(',').length, 8, '申込用は全行8列')));
  assert.deepEqual(check[1].rows, [['No', '受取人', '郵便番号', '住所', 'ニックネーム', '商品名', '数量', '注文番号'], [1, '試験 太郎41', '100-0001', '東京都千代田区千代田1-1', '購入者41', '試験商品 ×2', 2, 'order_T41']]);
  assert.deepEqual(core.buildCheckTables([order(1, { postal: '1000001', address: '東京都千代田区千代田1-1\n試験ビル101' })])[0].rows[1].slice(2, 4), ['100-0001', '東京都千代田区千代田1-1 試験ビル101']);
  assert.deepEqual(core.buildCheckTables([order(1, { products: [], quantity: 0 })])[0].rows[1].slice(5, 7), ['(商品名未取得)', '不明']);
});

test('確認用Excel: 列幅を中身に合わせ、特殊文字と「=」で始まる名前を文字列として書く', () => {
  const rows = core.buildCheckTables([order(1, { buyer: '=1+1', products: ['A&<"B">🧸\u0001 ×1'] })])[0].rows;
  assert.equal(core.columnWidth([['No'], [1]], 0), 5);
  assert.equal(core.columnWidth([['あ'.repeat(10)]], 0), 24);
  assert.equal(core.columnWidth([['あ'.repeat(100)]], 0), 60);
  const xml = new TextDecoder().decode(core.buildCheckXlsx(rows));
  assert.ok(xml.startsWith('PK'));
  assert.ok(xml.includes('A&amp;&lt;&quot;B&quot;&gt;🧸 ×1</t>'));
  assert.ok(xml.includes('t="inlineStr"><is><t xml:space="preserve">=1+1</t>') && !xml.includes('<f>'));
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
