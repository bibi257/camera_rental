// 種類の台帳（migrations/0005_categories.sql）の DB テスト。
// 実行: npm test
// 0001〜0005 を :memory: DB に順に適用し、初期投入の並び順と「その他」の扱いを検証する。

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'migrations');
const files = ['0001_init.sql', '0002_equipment_image.sql', '0003_loan_details.sql', '0004_member_admin.sql'];

// 0005 の直前（機材だけがあり、台帳はまだない）の状態を作る。
function setupBeforeCategories(equipmentRows) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const f of files) db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
  const insert = db.prepare('INSERT INTO equipment (id, name, category) VALUES (?, ?, ?)');
  for (const [id, category] of equipmentRows) insert.run(id, id, category);
  return db;
}

function applyCategoriesMigration(db) {
  db.exec(readFileSync(join(migrationsDir, '0005_categories.sql'), 'utf8'));
}

function ledger(db) {
  return db.prepare('SELECT name, sort_order FROM categories ORDER BY sort_order').all()
    .map((r) => [r.name, Number(r.sort_order)]);
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('初期投入: 機材の種類を名前順に sort_order 1 から振る', () => {
  const db = setupBeforeCategories([
    ['CAM01', 'カメラ'], ['LEN01', 'レンズ'], ['TRI01', '三脚'], ['CAM02', 'カメラ'],
  ]);
  applyCategoriesMigration(db);
  // 並びは従来の ORDER BY category（SQLite の既定の照合順）と同じ。「その他」は機材になくても入る。
  assert.deepEqual(ledger(db), [
    ['その他', 1], ['カメラ', 2], ['レンズ', 3], ['三脚', 4],
  ]);
});

test('「その他」は機材になくても台帳に必ず入る', () => {
  const db = setupBeforeCategories([['CAM01', 'カメラ']]);
  applyCategoriesMigration(db);
  const names = ledger(db).map(([name]) => name);
  assert.ok(names.includes('その他'));
  assert.equal(names.length, 2);
});

test('「その他」が機材にあれば、重複せず 1 行だけ入る', () => {
  const db = setupBeforeCategories([['TRI01', 'その他'], ['CAM01', 'カメラ']]);
  applyCategoriesMigration(db);
  const names = ledger(db).map(([name]) => name);
  assert.equal(names.filter((n) => n === 'その他').length, 1);
  assert.equal(names.length, 2);
});

test('sort_order は 1 から連番で、重複しない', () => {
  const db = setupBeforeCategories([
    ['A', 'カメラ'], ['B', 'レンズ'], ['C', '音響'], ['D', 'ストロボ'],
  ]);
  applyCategoriesMigration(db);
  const orders = ledger(db).map(([, order]) => order);
  assert.deepEqual(orders, orders.map((_, i) => i + 1));
});

test('機材が 1 件もなくても「その他」だけは入る', () => {
  const db = setupBeforeCategories([]);
  applyCategoriesMigration(db);
  assert.deepEqual(ledger(db).map(([name]) => name), ['その他']);
});

test('台帳の名前は空白だけにできない', () => {
  const db = setupBeforeCategories([]);
  applyCategoriesMigration(db);
  assert.throws(() => db.prepare('INSERT INTO categories (name, sort_order) VALUES (?, ?)').run('  ', 9),
    /CHECK constraint failed/);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}\n  ${err.message}`);
  }
}
if (failed > 0) {
  console.error(`${failed} 件失敗`);
  process.exit(1);
}
console.log(`すべて成功（${tests.length} 件）`);
