// 貸出の詳細（返却予定日・備考・予約）の DB テスト（設計: SPEC-loan-details.md §2.4・§7 の DB 観点 1〜10）。
// 実行: npm test
// migrations/0001 → 0002 → 0003 を :memory: DB に順に適用し、制約・トリガーを検証する。
// トリガーは date('now','+9 hours') を使うため、日付は SQL で「今日」からの相対日を作って使う（固定日付は使わない）。

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'migrations');
const sql0001 = readFileSync(join(migrationsDir, '0001_init.sql'), 'utf8');
const sql0002 = readFileSync(join(migrationsDir, '0002_equipment_image.sql'), 'utf8');
const sql0003 = readFileSync(join(migrationsDir, '0003_loan_details.sql'), 'utf8');

function openDb() {
  const db = new DatabaseSync(':memory:');
  // D1 と同じく外部キー制約を有効にする（SQLite は既定で無効）。
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

function seed(db) {
  db.exec(`
    INSERT INTO members (id, name) VALUES (1, 'テスト部員A'), (2, 'テスト部員B'), (3, 'テスト部員C');
    INSERT INTO equipment (id, name, category) VALUES
      ('CAM01', 'テストカメラ1', 'カメラ'),
      ('CAM02', 'テストカメラ2', 'カメラ'),
      ('CAM03', 'テストカメラ3', 'カメラ');
  `);
}

// 0001〜0003 をすべて適用し、部員・機材を投入した DB。
function setupDb() {
  const db = openDb();
  db.exec(sql0001);
  db.exec(sql0002);
  db.exec(sql0003);
  seed(db);
  return db;
}

// 「今日」（JST 暦日）から n 日後の 'YYYY-MM-DD'。トリガーと同じ式を使う。
function day(db, n) {
  return db.prepare("SELECT date('now', '+9 hours', ?) AS d").get(`${n} days`).d;
}

function count(db, sql, ...params) {
  return db.prepare(sql).get(...params).n;
}

// 貸出を 1 件作る（即時貸出。dueDate 省略で返却予定日未設定）。
function loan(db, equipmentId, memberId, dueDate = null, note = null) {
  return db.prepare(
    'INSERT INTO loans (equipment_id, member_id, due_date, note) VALUES (?, ?, ?, ?)'
  ).run(equipmentId, memberId, dueDate, note).lastInsertRowid;
}

function setDue(db, loanId, dueDate) {
  db.prepare('UPDATE loans SET due_date = ? WHERE id = ?').run(dueDate, loanId);
}

function giveBack(db, loanId) {
  db.prepare(
    "UPDATE loans SET returned_at = datetime('now'), returned_by_member_id = member_id WHERE id = ?"
  ).run(loanId);
}

function reserve(db, equipmentId, memberId, startDate, endDate, note = null) {
  return db.prepare(
    'INSERT INTO reservations (equipment_id, member_id, start_date, end_date, note) VALUES (?, ?, ?, ?, ?)'
  ).run(equipmentId, memberId, startDate, endDate, note).lastInsertRowid;
}

function cancel(db, reservationId, byMemberId) {
  db.prepare(
    "UPDATE reservations SET status = 'cancelled', cancelled_at = datetime('now'), cancelled_by_member_id = ? WHERE id = ?"
  ).run(byMemberId, reservationId);
}

// D1 の batch（1 トランザクション）を模す。途中で例外が出たら全部戻す。
function batch(db, fn) {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// 予約の受け取り（API と同じ batch: loans 行の作成 + 予約を fulfilled に）。
function pickup(db, reservationId, byMemberId) {
  const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId);
  batch(db, () => {
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO loans (equipment_id, member_id, due_date, note, reservation_id) VALUES (?, ?, ?, ?, ?)'
    ).run(r.equipment_id, byMemberId, r.end_date, r.note, r.id);
    db.prepare(
      "UPDATE reservations SET status = 'fulfilled', loan_id = ? WHERE id = ? AND status = 'active'"
    ).run(lastInsertRowid, r.id);
  });
}

const cases = [
  // ── 二重貸出防止（0001 のケースの再実行。0003 適用後も効くこと）──
  {
    name: '[既存] 未返却の機材への2件目の貸出は UNIQUE 制約で失敗する',
    run() {
      const db = setupDb();
      loan(db, 'CAM01', 1, day(db, 7));
      assert.throws(() => loan(db, 'CAM01', 2, day(db, 7)), /UNIQUE constraint failed/);
    },
  },
  {
    name: '[既存] 返却後は同じ機材を再び借りられる',
    run() {
      const db = setupDb();
      const first = loan(db, 'CAM01', 1, day(db, 7));
      giveBack(db, first);
      loan(db, 'CAM01', 2, day(db, 7));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 1);
    },
  },
  {
    name: '[既存・0003 で変更] 返却取り消し（returned_at を NULL に戻す）は LOAN_IMMUTABLE で拒否される（二重貸出は T9 が先に止める）',
    run() {
      const db = setupDb();
      const first = loan(db, 'CAM01', 1, day(db, 7));
      giveBack(db, first);
      loan(db, 'CAM01', 2, day(db, 7));
      assert.throws(
        () => db.prepare('UPDATE loans SET returned_at = NULL WHERE id = ?').run(first),
        /LOAN_IMMUTABLE/
      );
    },
  },
  {
    name: '[既存] 別の機材なら同時に貸出中でもよい',
    run() {
      const db = setupDb();
      loan(db, 'CAM01', 1, day(db, 7));
      loan(db, 'CAM02', 1, day(db, 7));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 2);
    },
  },

  // ── §2.4 組み合わせ表 ──
  {
    name: '#1 貸出中（返却予定 D+3）の機材は、D+4〜D+6 の予約ができる',
    run() {
      const db = setupDb();
      loan(db, 'CAM01', 1, day(db, 3));
      reserve(db, 'CAM01', 2, day(db, 4), day(db, 6));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM reservations'), 1);
    },
  },
  {
    name: '#2 返却予定日当日（D+3）からの予約は不可（LOAN_CONFLICT）',
    run() {
      const db = setupDb();
      loan(db, 'CAM01', 1, day(db, 3));
      assert.throws(() => reserve(db, 'CAM01', 2, day(db, 3), day(db, 5)), /LOAN_CONFLICT/);
    },
  },
  {
    name: '#3 返却日未設定の貸出中は予約できず、返却日を D+3 に設定すると D+5〜D+6 は予約できる',
    run() {
      const db = setupDb();
      const loanId = loan(db, 'CAM01', 1, null);
      assert.throws(() => reserve(db, 'CAM01', 2, day(db, 5), day(db, 6)), /LOAN_CONFLICT/);
      setDue(db, loanId, day(db, 3));
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 6));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM reservations'), 1);
    },
  },
  {
    name: '#3 補足: 返却後（returned_at 設定済み）なら返却日未設定でも予約できる',
    run() {
      const db = setupDb();
      const loanId = loan(db, 'CAM01', 1, null);
      giveBack(db, loanId);
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 6));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM reservations'), 1);
    },
  },
  {
    name: '#4 予約 D+5〜D+7 があっても、D+4 返却の貸出は可',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      loan(db, 'CAM01', 3, day(db, 4));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 1);
    },
  },
  {
    name: '#5 予約 D+5〜D+7 に重なる返却予定 D+5 の貸出は不可（RESERVATION_CONFLICT）',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      assert.throws(() => loan(db, 'CAM01', 3, day(db, 5)), /RESERVATION_CONFLICT/);
    },
  },
  {
    name: '#6 今日からの予約（D〜D+2）がある機材は、いま貸出できない（RESERVATION_CONFLICT）',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      assert.throws(() => loan(db, 'CAM01', 3, day(db, 1)), /RESERVATION_CONFLICT/);
    },
  },
  {
    name: '#7 予約の受け取りで loan が作られ、予約は fulfilled・返却予定日は予約の終了日',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2), '撮影会用');
      pickup(db, resId, 2);
      const l = db.prepare('SELECT * FROM loans WHERE reservation_id = ?').get(resId);
      assert.equal(l.due_date, day(db, 2));
      assert.equal(l.note, '撮影会用');
      const r = db.prepare('SELECT status, loan_id FROM reservations WHERE id = ?').get(resId);
      assert.equal(r.status, 'fulfilled');
      assert.equal(r.loan_id, l.id);
    },
  },
  {
    name: '#8 本人の予約（D+5〜D+7）と重なる本人の貸出（返却 D+6）は不可（RESERVATION_CONFLICT）',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      assert.throws(() => loan(db, 'CAM01', 2, day(db, 6)), /RESERVATION_CONFLICT/);
    },
  },
  {
    name: '#9 予約 D+5〜D+7 と D+7〜D+9 は端の 1 日（D+7）で重なるので不可（RESERVATION_OVERLAP）',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      assert.throws(() => reserve(db, 'CAM01', 3, day(db, 7), day(db, 9)), /RESERVATION_OVERLAP/);
    },
  },
  {
    name: '#10 予約 D+5〜D+7 の翌日 D+8 からの予約は可',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      reserve(db, 'CAM01', 3, day(db, 8), day(db, 9));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM reservations'), 2);
    },
  },
  {
    name: '#11 貸出中（返却 D+3）の延長（D+5）が予約（D+4〜）と重なると不可（RESERVATION_CONFLICT）',
    run() {
      const db = setupDb();
      const loanId = loan(db, 'CAM01', 1, day(db, 3));
      reserve(db, 'CAM01', 2, day(db, 4), day(db, 6));
      assert.throws(() => setDue(db, loanId, day(db, 5)), /RESERVATION_CONFLICT/);
      // 失敗した延長は反映されていない
      assert.equal(db.prepare('SELECT due_date FROM loans WHERE id = ?').get(loanId).due_date, day(db, 3));
    },
  },
  {
    name: '#12 返却予定を過ぎた未返却（超過）の機材は、予約の受け取りが二重貸出防止で不可',
    run() {
      const db = setupDb();
      loan(db, 'CAM01', 1, day(db, -1));
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      assert.throws(() => pickup(db, resId, 2), /UNIQUE constraint failed/);
      assert.equal(db.prepare('SELECT status FROM reservations WHERE id = ?').get(resId).status, 'active');
    },
  },
  {
    name: '#15 同じ予約は 2 回受け取れない（受け取り済みの予約は RESERVATION_INVALID）',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      pickup(db, resId, 2);
      assert.throws(() => pickup(db, resId, 2), /RESERVATION_INVALID/);
    },
  },
  {
    name: '#15 補足: 予約が active のまま 2 件目の loan を入れると、一意インデックス（reservation_id）で止まる',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      const first = db.prepare(
        'INSERT INTO loans (equipment_id, member_id, due_date, reservation_id) VALUES (?, ?, ?, ?)'
      ).run('CAM01', 2, day(db, 2), resId).lastInsertRowid;
      giveBack(db, first);
      assert.throws(
        () => db.prepare(
          'INSERT INTO loans (equipment_id, member_id, due_date, reservation_id) VALUES (?, ?, ?, ?)'
        ).run('CAM01', 2, day(db, 2), resId),
        /UNIQUE constraint failed/
      );
    },
  },
  {
    name: '#14 修理中の機材は予約できるが、受け取りは T1 で拒否（EQUIPMENT_UNAVAILABLE）。予約は active のまま',
    run() {
      const db = setupDb();
      db.prepare("UPDATE equipment SET condition = 'repair' WHERE id = 'CAM01'").run();
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      assert.throws(() => pickup(db, resId, 2), /EQUIPMENT_UNAVAILABLE/);
      assert.equal(db.prepare('SELECT status FROM reservations WHERE id = ?').get(resId).status, 'active');
    },
  },

  // ── §7 の 3〜5: 端の日付・NULL・キャンセル/受け取り済みの扱い・T8 ──
  {
    name: '端の日付: 返却予定日当日（D+3）と予約開始日が同じ→拒否、翌日（D+4）→許可',
    run() {
      const db = setupDb();
      loan(db, 'CAM01', 1, day(db, 3));
      assert.throws(() => reserve(db, 'CAM01', 2, day(db, 3), day(db, 4)), /LOAN_CONFLICT/);
      reserve(db, 'CAM01', 2, day(db, 4), day(db, 5));
    },
  },
  {
    name: 'キャンセル済みの予約は重なりに数えない（キャンセル後の貸出は可）',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      cancel(db, resId, 2);
      loan(db, 'CAM01', 3, day(db, 6));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 1);
    },
  },
  {
    name: '受け取り済み・返却後の予約は重なりに数えない（返却後は重なる予約を作れる）',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      pickup(db, resId, 2);
      giveBack(db, db.prepare('SELECT loan_id FROM reservations WHERE id = ?').get(resId).loan_id);
      reserve(db, 'CAM01', 3, day(db, 1), day(db, 3));
    },
  },
  {
    name: 'T8: キャンセル済みの予約を active に戻す UPDATE は拒否（RESERVATION_IMMUTABLE）',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      cancel(db, resId, 2);
      assert.throws(
        () => db.prepare(
          "UPDATE reservations SET status = 'active', cancelled_at = NULL, cancelled_by_member_id = NULL WHERE id = ?"
        ).run(resId),
        /RESERVATION_IMMUTABLE/
      );
    },
  },
  {
    name: 'T8: 予約の日付変更 UPDATE は拒否（RESERVATION_IMMUTABLE）',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      assert.throws(
        () => db.prepare('UPDATE reservations SET end_date = ? WHERE id = ?').run(day(db, 8), resId),
        /RESERVATION_IMMUTABLE/
      );
    },
  },

  // ── §7 の 6: 受け取りの権限・期間 ──
  {
    name: '受け取り: 他人の予約は RESERVATION_INVALID',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 1, day(db, 0), day(db, 2));
      assert.throws(() => pickup(db, resId, 2), /RESERVATION_INVALID/);
    },
  },
  {
    name: '受け取り: 期間前（開始が明日）は RESERVATION_INVALID',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 1), day(db, 2));
      assert.throws(() => pickup(db, resId, 2), /RESERVATION_INVALID/);
    },
  },
  {
    name: '受け取り: 期間後（終了が昨日）は RESERVATION_INVALID',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, -2), day(db, -1));
      assert.throws(() => pickup(db, resId, 2), /RESERVATION_INVALID/);
    },
  },
  {
    name: '受け取り: キャンセル済みの予約は RESERVATION_INVALID',
    run() {
      const db = setupDb();
      const resId = reserve(db, 'CAM01', 2, day(db, 0), day(db, 2));
      cancel(db, resId, 2);
      assert.throws(() => pickup(db, resId, 2), /RESERVATION_INVALID/);
    },
  },

  // ── §7 の 7: 一括（1 トランザクション）は全部成功か全部失敗 ──
  {
    name: '一括貸出: 3 点中 1 点が貸出中なら 0 件（全部ロールバック）',
    run() {
      const db = setupDb();
      loan(db, 'CAM03', 2, day(db, 7));
      assert.throws(
        () => batch(db, () => {
          loan(db, 'CAM01', 1, day(db, 7));
          loan(db, 'CAM02', 1, day(db, 7));
          loan(db, 'CAM03', 1, day(db, 7));
        }),
        /UNIQUE constraint failed/
      );
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE member_id = 1'), 0);
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans'), 1);
    },
  },
  {
    name: '一括予約: 2 点目が既存予約と重なると 0 件（全部ロールバック）',
    run() {
      const db = setupDb();
      reserve(db, 'CAM02', 3, day(db, 5), day(db, 7));
      assert.throws(
        () => batch(db, () => {
          reserve(db, 'CAM01', 1, day(db, 1), day(db, 2));
          reserve(db, 'CAM02', 1, day(db, 6), day(db, 6));
        }),
        /RESERVATION_OVERLAP/
      );
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM reservations WHERE member_id = 1'), 0);
    },
  },

  // ── §7 の 8: CHECK ──
  {
    name: 'CHECK: 不正な日付（2026-02-30）は予約の開始日でも返却予定日でも拒否',
    run() {
      const db = setupDb();
      assert.throws(() => reserve(db, 'CAM01', 1, '2026-02-30', '2026-03-01'), /CHECK constraint failed/);
      assert.throws(() => loan(db, 'CAM01', 1, '2026-02-30'), /CHECK constraint failed/);
    },
  },
  {
    name: 'CHECK: 形式の違う日付（2026/12/10・空文字）は拒否',
    run() {
      const db = setupDb();
      assert.throws(() => reserve(db, 'CAM01', 1, '2026/12/10', '2026/12/11'), /CHECK constraint failed/);
      assert.throws(() => reserve(db, 'CAM01', 1, '', day(db, 1)), /CHECK constraint failed/);
    },
  },
  {
    name: 'CHECK: 終了日が開始日より前（end < start）は拒否',
    run() {
      const db = setupDb();
      assert.throws(() => reserve(db, 'CAM01', 1, day(db, 5), day(db, 4)), /CHECK constraint failed/);
    },
  },
  {
    name: 'CHECK: 備考 201 文字は拒否、200 文字は許可',
    run() {
      const db = setupDb();
      assert.throws(
        () => reserve(db, 'CAM01', 1, day(db, 1), day(db, 2), 'あ'.repeat(201)),
        /CHECK constraint failed/
      );
      reserve(db, 'CAM01', 1, day(db, 1), day(db, 2), 'あ'.repeat(200));
      assert.throws(() => loan(db, 'CAM02', 1, day(db, 1), 'あ'.repeat(201)), /CHECK constraint failed/);
    },
  },

  // ── §7 の 9: 機材の状態 ──
  {
    name: '廃棄機材は予約できず（EQUIPMENT_UNAVAILABLE）、貸出もできない（T1）',
    run() {
      const db = setupDb();
      db.prepare("UPDATE equipment SET condition = 'retired' WHERE id = 'CAM01'").run();
      assert.throws(() => reserve(db, 'CAM01', 1, day(db, 1), day(db, 2)), /EQUIPMENT_UNAVAILABLE/);
      assert.throws(() => loan(db, 'CAM01', 1, day(db, 1)), /EQUIPMENT_UNAVAILABLE/);
    },
  },

  // ── §7 の 10: 移行（0002 の DB に貸出を入れてから 0003 を適用）──
  {
    name: '移行: 0002 時点の貸出中・返却済みの行は 0003 適用後も残り、due_date は NULL のまま',
    run() {
      const db = openDb();
      db.exec(sql0001);
      db.exec(sql0002);
      seed(db);
      db.prepare("INSERT INTO loans (equipment_id, member_id) VALUES ('CAM01', 1)").run();
      db.prepare(
        "INSERT INTO loans (equipment_id, member_id, returned_at) VALUES ('CAM02', 2, datetime('now'))"
      ).run();

      db.exec(sql0003);

      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans'), 2);
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE due_date IS NULL'), 2);
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 1);
      // 移行後の未設定の貸出中は、他人の予約を塞ぐ（表 #3）
      assert.throws(() => reserve(db, 'CAM01', 2, day(db, 5), day(db, 6)), /LOAN_CONFLICT/);
    },
  },

  // ── T9: loan の返却取り消し・付け替えの禁止 / 正規の更新は通る ──
  {
    name: 'T9: 返却済み loan の returned_at を NULL に戻す UPDATE は拒否（LOAN_IMMUTABLE）',
    run() {
      const db = setupDb();
      const first = loan(db, 'CAM01', 1, day(db, 7));
      giveBack(db, first);
      assert.throws(
        () => db.prepare('UPDATE loans SET returned_at = NULL WHERE id = ?').run(first),
        /LOAN_IMMUTABLE/
      );
      assert.notEqual(db.prepare('SELECT returned_at FROM loans WHERE id = ?').get(first).returned_at, null);
    },
  },
  {
    name: 'T9: loan の equipment_id を差し替える UPDATE は拒否（LOAN_IMMUTABLE）',
    run() {
      const db = setupDb();
      const first = loan(db, 'CAM01', 1, day(db, 7));
      assert.throws(
        () => db.prepare('UPDATE loans SET equipment_id = ? WHERE id = ?').run('CAM02', first),
        /LOAN_IMMUTABLE/
      );
      assert.equal(db.prepare('SELECT equipment_id FROM loans WHERE id = ?').get(first).equipment_id, 'CAM01');
    },
  },
  {
    name: 'T9: loan の member_id・reservation_id の付け替えは拒否（LOAN_IMMUTABLE）',
    run() {
      const db = setupDb();
      const first = loan(db, 'CAM01', 1, day(db, 7));
      assert.throws(
        () => db.prepare('UPDATE loans SET member_id = 2 WHERE id = ?').run(first),
        /LOAN_IMMUTABLE/
      );
      assert.throws(
        () => db.prepare('UPDATE loans SET reservation_id = ? WHERE id = ?').run(
          reserve(db, 'CAM02', 3, day(db, 10), day(db, 11)), first
        ),
        /LOAN_IMMUTABLE/
      );
    },
  },
  {
    name: 'T9: 正規の返却（NULL→日時）・due_date の変更・note・overdue_notified_at の更新は成功する',
    run() {
      const db = setupDb();
      const first = loan(db, 'CAM01', 1, day(db, 3));
      setDue(db, first, day(db, 5));
      db.prepare('UPDATE loans SET note = ?, overdue_notified_at = ? WHERE id = ?')
        .run('延長', "2026-01-01T00:00:00Z", first);
      giveBack(db, first);
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 0);
      assert.equal(db.prepare('SELECT due_date FROM loans WHERE id = ?').get(first).due_date, day(db, 5));
    },
  },

  // ── T2: 返却済みの履歴行の INSERT は、将来の予約と重なっても通る ──
  {
    name: 'T2 補足: returned_at を入れた履歴行の INSERT は、将来の予約と重なっても成功する',
    run() {
      const db = setupDb();
      reserve(db, 'CAM01', 2, day(db, 5), day(db, 7));
      db.prepare(
        "INSERT INTO loans (equipment_id, member_id, due_date, returned_at) VALUES ('CAM01', 1, ?, datetime('now'))"
      ).run(day(db, 6));
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans'), 1);
      assert.equal(count(db, 'SELECT COUNT(*) AS n FROM loans WHERE returned_at IS NULL'), 0);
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
