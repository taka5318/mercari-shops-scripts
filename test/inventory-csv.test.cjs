const { test } = require('node:test');
const assert = require('node:assert/strict');
const { itemsToCsv, prepareCsvImport, mergeCsvInventory, diffForSync, itemToSheetRow, addToItems } = require('../inventory.user.js');

const date = '2026-12-13';
const jan = '4901234567894';
const item = { id: 10, name: '定番商品', jan, asin: 'B123456789', purchaseDate: date, unitPrice: 120, quantity: 3 };

test('書き出しCSVを再度読み込むと引用符・改行・数量ゼロを含めて復元される', () => {
  const original = { ...item, name: '商品,"テスト"\n二段目', quantity: 0 };
  const preview = prepareCsvImport('\uFEFF' + itemsToCsv([original]), date);
  assert.equal(preview.invalid, 0);
  assert.equal(preview.quantity, 0);
  assert.deepEqual(preview.entries, [{ name: original.name, asin: item.asin, jan,
    purchaseDate: date, unitPrice: 120, quantity: 0 }]);
});

test('見出しあり・なし／別名・順番違いの列／全角数字を取り込める', () => {
  const withHeader = prepareCsvImport('quantity,name,purchaseDate\r\n２,商品A,2024/2/29 18:12\r\n３,商品B,', date);
  assert.equal(withHeader.quantity, 5);
  assert.equal(withHeader.entries[0].purchaseDate, '2024-02-29');
  assert.equal(withHeader.entries[1].purchaseDate, date);
  assert.equal(withHeader.entries[1].unitPrice, null);
  const noHeader = prepareCsvImport('商品A,B123456789,' + jan + ',2026/1/3,"¥1,200",３', date);
  assert.equal(noHeader.entries[0].unitPrice, 1200);
  assert.equal(noHeader.entries[0].quantity, 3);
});

test('空ファイルと見出しのみのファイルは取り込み可能行がゼロになる', () => {
  for (const text of ['', '商品名,数量\r\n']) {
    assert.deepEqual(prepareCsvImport(text, date), { entries: [], quantity: 0, invalid: 0, errors: [] });
  }
});

test('区切り文字違い・数量列欠落・内容不明のファイルは置換の対象にしない', () => {
  for (const text of ['商品名\t数量\n商品A\t2', 'abc;def\nitem;2', '商品名,単価\n商品A,300', '読めない内容']) {
    const preview = prepareCsvImport(text, date);
    assert.equal(preview.entries.length, 0);
    assert.ok(preview.invalid);
  }
});

test('不正な日付・JAN・数量・金額・余分な列を検出し、有効な行だけをプレビューする', () => {
  const text = ['商品名,JAN,購入日,数量,金額', '商品A,,,4,0', '商品B,,2026/2/29,1,',
    '商品C,4901234567890,,1,', '商品D,,,2.5,', '商品E,,,,', '商品F,,,1,-3', '商品G,,,1,200,0'].join('\n');
  const preview = prepareCsvImport(text, date);
  assert.equal(preview.invalid, 6);
  assert.equal(preview.entries.length, 1);
  assert.equal(preview.quantity, 4);
  assert.equal(preview.errors.length, 5);
  assert.match(preview.errors[0], /購入日/);
  assert.throws(() => prepareCsvImport('商品名,数量\n"foo"bar,1', date), /引用符/);
});

test('同じロットを追加時に合算し、JANのない行は個別に保持する', () => {
  const entries = [{ ...item, id: 11, quantity: 2 }, { ...item, id: 12, quantity: 5 },
    { ...item, id: 13, jan: '' }, { ...item, id: 14, jan: '' }];
  const result = mergeCsvInventory([item], entries, false);
  assert.deepEqual(result.map(row => [row.id, row.quantity]), [[13, 3], [14, 3], [10, 10]]);
  assert.equal(item.quantity, 3);
  assert.equal(entries[0].quantity, 2);
  assert.throws(() => mergeCsvInventory([item], [{ ...item, quantity: 999999 }], false), /上限/);
  assert.equal(item.quantity, 3);
});

test('同内容への置換は既存のIDとスプシの行を保ち、ロット違いは独立する', () => {
  const manual = { ...item, id: 20, jan: '' };
  const anotherManual = { ...manual, id: 21 };
  const otherDate = { ...item, id: 30, purchaseDate: '2025-01-01', priceNote: '領収書の注文合計' };
  const current = [manual, anotherManual, otherDate, item];
  const incoming = current.map((row, i) => ({ ...row, id: 100 + i, priceNote: '' }));
  const replaced = mergeCsvInventory(current, incoming, true);
  assert.deepEqual(replaced.map(row => row.id), current.map(row => row.id));
  const synced = Object.fromEntries(current.map(row => [row.id, itemToSheetRow(row)]));
  assert.deepEqual(diffForSync(replaced, synced), { upserts: [], deletes: [] });
  const merged = mergeCsvInventory(current, [incoming[3], incoming[3]], true);
  assert.deepEqual(merged.map(row => [row.id, row.quantity]), [[10, 6]]);
});

test('Excelが残す空の行（カンマだけの行）はエラーにせず読み飛ばす', () => {
  const preview = prepareCsvImport(itemsToCsv([item]) + ',,,,,,\r\n , ,,,,,\r\n', date);
  assert.equal(preview.invalid, 0);
  assert.equal(preview.entries.length, 1);
  assert.equal(prepareCsvImport('商品名,数量\r\n,5\r\n', date).invalid, 1);
});

test('取得失敗の行に商品名とASINがそろったら、取得失敗の表示を残さない', () => {
  const row = { ...item, name: '', asin: '', lookupStatus: 'failed', candidates: [] };
  addToItems([row], { ...item, id: 11 });
  assert.equal(row.lookupStatus, 'ok');
});
