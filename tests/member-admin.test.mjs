// 部員の削除（論理削除）・貸出禁止の DB テスト（migrations/0004_member_admin.sql）。
// 実行: npm test
// 0001〜0004 を :memory: DB に順に適用し、禁止のトリガー（T10・T11）と制約を検証する。

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'migrations');
const files = ['0001_init.sql', '0002_equipment_image.sql', '0003_loan_details.sql', '0004_member_admin.sql'];

function setupDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const f of files) db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
  db.exec(`
    INSERT INTO members (id, name) VALUES (1, '部員A'), (2, '部員B');
    INSERT INTO equipment (id, name, category) VALUES
      ('CAM01', 'カメラ1', 'カメラ'),
      ('CAM02', 'カメラ2', 'カメラ'),
      ('LEN01', 'レンズ1', 'レンズ');
  `);
  return db;
}

function day(db, n) {
  return db.prepare("SELECT date('now', '+9 hours', ?) AS d").get(`${n} days`).d;
}

function borrow(db, equipmentId, memberId) {
  return db.prepare('INSERT INTO loans (equipment_id, member_id, due_date) VALUES (?, ?, ?)')
    .run(equipmentId, memberId, day(db, 3));
}

function reserve(db, equipmentId, memberId) {
  return db.prepare('INSERT INTO reservations (equipment_id, member_id, start_date, end_date) VALUES (?, ?, ?, ?)')
    .run(equipmentId, memberId, day(db, 5), day(db, 6));
}

function banEquipment(db, memberId, equipmentId) {
  db.prepare('INSERT INTO member_bans (member_id, equipment_id) VALUES (?, ?)').run(memberId, equipmentId);
}

function banCategory(db, memberId, category) {
  db.prepare('INSERT INTO member_bans (member_id, category) VALUES (?, ?)').run(memberId, category);
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('機材 1 点の禁止: その機材は借りられない・予約できない', () => {
  const db = setupDb();
  banEquipment(db, 1, 'CAM01');
  assert.throws(() => borrow(db, 'CAM01', 1), /MEMBER_BANNED/);
  assert.throws(() => reserve(db, 'CAM01', 1), /MEMBER_BANNED/);
});

test('機材 1 点の禁止: 同じ種類の別の機材は借りられる', () => {
  const db = setupDb();
  banEquipment(db, 1, 'CAM01');
  borrow(db, 'CAM02', 1);
  reserve(db, 'LEN01', 1);
});

test('機材 1 点の禁止: ほかの部員は借りられる', () => {
  const db = setupDb();
  banEquipment(db, 1, 'CAM01');
  borrow(db, 'CAM01', 2);
});

test('種類の禁止: その種類の機材すべてが借りられない・予約できない', () => {
  const db = setupDb();
  banCategory(db, 1, 'カメラ');
  assert.throws(() => borrow(db, 'CAM01', 1), /MEMBER_BANNED/);
  assert.throws(() => borrow(db, 'CAM02', 1), /MEMBER_BANNED/);
  assert.throws(() => reserve(db, 'CAM02', 1), /MEMBER_BANNED/);
  borrow(db, 'LEN01', 1);
});

test('種類の禁止: 機材の種類を変えると、新しい種類の禁止が効く', () => {
  const db = setupDb();
  banCategory(db, 1, 'レンズ');
  db.exec("UPDATE equipment SET category = 'レンズ' WHERE id = 'CAM02'");
  assert.throws(() => borrow(db, 'CAM02', 1), /MEMBER_BANNED/);
});

test('禁止を解除すると借りられる', () => {
  const db = setupDb();
  banCategory(db, 1, 'カメラ');
  db.exec("DELETE FROM member_bans WHERE member_id = 1 AND category = 'カメラ'");
  borrow(db, 'CAM01', 1);
});

test('禁止前の予約は受け取れない（受け取りも貸出として拒否）', () => {
  const db = setupDb();
  const resId = db.prepare(
    'INSERT INTO reservations (equipment_id, member_id, start_date, end_date) VALUES (?, ?, ?, ?)'
  ).run('CAM01', 1, day(db, 0), day(db, 2)).lastInsertRowid;
  banEquipment(db, 1, 'CAM01');
  assert.throws(() => db.prepare(
    'INSERT INTO loans (equipment_id, member_id, due_date, reservation_id) VALUES (?, ?, ?, ?)'
  ).run('CAM01', 1, day(db, 2), resId), /MEMBER_BANNED/);
});

test('禁止の重複は一意制約で拒否', () => {
  const db = setupDb();
  banEquipment(db, 1, 'CAM01');
  banCategory(db, 1, 'カメラ');
  assert.throws(() => banEquipment(db, 1, 'CAM01'), /UNIQUE constraint failed/);
  assert.throws(() => banCategory(db, 1, 'カメラ'), /UNIQUE constraint failed/);
  banEquipment(db, 2, 'CAM01'); // 別の部員なら同じ機材でもよい
});

test('禁止は機材か種類のどちらか一方だけ', () => {
  const db = setupDb();
  assert.throws(() => db.prepare('INSERT INTO member_bans (member_id) VALUES (1)').run(), /CHECK constraint failed/);
  assert.throws(() => db.prepare(
    "INSERT INTO member_bans (member_id, equipment_id, category) VALUES (1, 'CAM01', 'カメラ')"
  ).run(), /CHECK constraint failed/);
  assert.throws(() => db.prepare("INSERT INTO member_bans (member_id, category) VALUES (1, '  ')").run(),
    /CHECK constraint failed/);
});

test('存在しない機材・部員の禁止は外部キーで拒否', () => {
  const db = setupDb();
  assert.throws(() => banEquipment(db, 1, 'NOPE'), /FOREIGN KEY constraint failed/);
  assert.throws(() => banEquipment(db, 99, 'CAM01'), /FOREIGN KEY constraint failed/);
});

test('論理削除: deleted_at を入れても貸出の履歴は残る', () => {
  const db = setupDb();
  borrow(db, 'CAM01', 2);
  db.exec("UPDATE loans SET returned_at = datetime('now') WHERE member_id = 2");
  db.exec("UPDATE members SET deleted_at = datetime('now') WHERE id = 2");
  const n = db.prepare('SELECT COUNT(*) AS n FROM loans WHERE member_id = 2').get().n;
  assert.equal(n, 1);
  const visible = db.prepare('SELECT COUNT(*) AS n FROM members WHERE deleted_at IS NULL').get().n;
  assert.equal(visible, 1);
});

test('論理削除: 有効な予約は取り消しにできる（予約の不変トリガーに当たらない）', () => {
  const db = setupDb();
  reserve(db, 'CAM01', 2);
  db.exec(`UPDATE reservations SET status = 'cancelled', cancelled_at = datetime('now'), cancelled_by_member_id = 1
           WHERE member_id = 2 AND status = 'active'`);
  const n = db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE member_id = 2 AND status = 'active'").get().n;
  assert.equal(n, 0);
});

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`ok - ${t.name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${t.name}`);
    console.log(err);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
