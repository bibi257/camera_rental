// 二重貸出防止のテスト（追加依存なし、Node 組み込みの node:sqlite を使用）。
// 実行: npm test
// migrations/0001_init.sql を :memory: DB に適用し、貸出の制約を検証する。

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(join(here, '..', 'migrations', '0001_init.sql'), 'utf8');

// ケースごとに新しい DB を作り、マイグレーションと最小のデータを投入する。
function setupDb() {
  const db = new DatabaseSync(':memory:');
  // D1 と同じく外部キー制約を有効にする（SQLite は既定で無効）。
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(migrationSql);
  db.exec(`
    INSERT INTO members (id, name) VALUES (1, 'テスト部員A'), (2, 'テスト部員B');
    INSERT INTO equipment (id, name, category) VALUES
      ('CAM01', 'テストカメラ1', 'カメラ'),
      ('CAM02', 'テストカメラ2', 'カメラ');
  `);
  return db;
}

function borrow(db, equipmentId, memberId) {
  db.prepare('INSERT INTO loans (equipment_id, member_id) VALUES (?, ?)').run(equipmentId, memberId);
}

function giveBack(db, equipmentId, memberId) {
  db.prepare(
    `UPDATE loans SET returned_at = datetime('now'), returned_by_member_id = ?
     WHERE equipment_id = ? AND returned_at IS NULL`
  ).run(memberId, equipmentId);
}

const cases = [
  {
    name: '未返却の機材への2件目の貸出は UNIQUE 制約で失敗する',
    run() {
      const db = setupDb();
      borrow(db, 'CAM01', 1);
      assert.throws(() => borrow(db, 'CAM01', 2), /UNIQUE constraint failed/);
    },
  },
  {
    name: '返却後は同じ機材を再び借りられる',
    run() {
      const db = setupDb();
      borrow(db, 'CAM01', 1);
      giveBack(db, 'CAM01', 1);
      borrow(db, 'CAM01', 2);
      const active = db
        .prepare('SELECT COUNT(*) AS n FROM loans WHERE equipment_id = ? AND returned_at IS NULL')
        .get('CAM01');
      assert.equal(active.n, 1);
    },
  },
  {
    name: '別の機材なら同時に貸出中でもよい',
    run() {
      const db = setupDb();
      borrow(db, 'CAM01', 1);
      borrow(db, 'CAM02', 1);
      const active = db
        .prepare('SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL')
        .get();
      assert.equal(active.n, 2);
    },
  },
  {
    name: '返却取り消し（returned_at を NULL に戻す）でも二重貸出は失敗する',
    run() {
      const db = setupDb();
      borrow(db, 'CAM01', 1);
      giveBack(db, 'CAM01', 1);
      borrow(db, 'CAM01', 2);
      assert.throws(
        () => db.prepare(
          `UPDATE loans SET returned_at = NULL
           WHERE equipment_id = 'CAM01' AND member_id = 1`
        ).run(),
        /UNIQUE constraint failed/
      );
    },
  },
  {
    name: '貸出中の機材IDへの付け替え（UPDATE equipment_id）でも二重貸出は失敗する',
    run() {
      const db = setupDb();
      borrow(db, 'CAM01', 1);
      borrow(db, 'CAM02', 2);
      assert.throws(
        () => db.prepare(
          `UPDATE loans SET equipment_id = 'CAM01'
           WHERE equipment_id = 'CAM02' AND returned_at IS NULL`
        ).run(),
        /UNIQUE constraint failed/
      );
    },
  },
  {
    name: '返却日時が空文字の貸出は CHECK 制約で失敗する',
    run() {
      const db = setupDb();
      assert.throws(
        () => db.prepare(
          `INSERT INTO loans (equipment_id, member_id, returned_at) VALUES ('CAM01', 1, '')`
        ).run(),
        /CHECK constraint failed/
      );
    },
  },
  {
    name: '存在しない機材・部員への貸出は外部キー制約で失敗する',
    run() {
      const db = setupDb();
      assert.throws(() => borrow(db, 'XXX99', 1), /FOREIGN KEY constraint failed/);
      assert.throws(() => borrow(db, 'CAM01', 999), /FOREIGN KEY constraint failed/);
    },
  },
];

let failed = 0;
for (const testCase of cases) {
  try {
    testCase.run();
    console.log(`OK   ${testCase.name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${testCase.name}`);
    console.error(error);
  }
}

if (failed > 0) {
  console.error(`\n${failed} 件失敗しました`);
  process.exit(1);
}
console.log(`\n${cases.length} 件すべて成功`);
