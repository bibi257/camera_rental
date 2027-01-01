// 管理者の有効な予約一覧（GET /api/admin/reservations）と取り消し連携のテスト（#51）。
// 実行: npm test

import { createRunner } from './helpers.mjs';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const { default: app } = await import('../src/index.ts');
const { signSession, SESSION_COOKIE } = await import('../src/lib/auth-cookie.ts');

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'migrations');
const SECRET = 'test-cookie-secret';

function d1(db) {
  const statement = (sql, args = []) => ({
    _sql: sql,
    _args: args,
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (sql) => statement(sql),
    batch: async (stmts) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          const stmt = db.prepare(s._sql);
          if (/^\s*(SELECT|.*RETURNING\b)/is.test(s._sql)) {
            out.push({ results: stmt.all(...s._args), meta: { changes: 0 } });
          } else {
            const r = stmt.run(...s._args);
            out.push({ results: [], meta: { changes: Number(r.changes) } });
          }
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
  }
  db.exec(`
    INSERT INTO members (id, name, is_admin, is_active) VALUES
      (1, '管理者A', 1, 1),
      (2, '部員B', 0, 1),
      (3, '部員C', 0, 0),
      (4, '部員D', 0, 1);
    INSERT INTO equipment (id, name, category, condition) VALUES
      ('CAM01', 'ミラーレス1', 'カメラ', 'available'),
      ('LEN01', '標準レンズ', 'レンズ', 'available');
  `);
  return db;
}

function day(db, n) {
  return db.prepare("SELECT date('now', '+9 hours', ?) AS d").get(`${n} days`).d;
}

async function req(db, path, { method = 'GET', memberId = null, body } = {}) {
  const headers = {};
  if (memberId !== null) {
    const token = await signSession(memberId, SECRET);
    headers.Cookie = `${SESSION_COOKIE}=${token}`;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const env = { DB: d1(db), COOKIE_SECRET: SECRET };
  return app.request(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }, env);
}

const { test, run } = createRunner();

test('未ログインは 401、一般部員は 403 で一覧を取得できない', async () => {
  const db = setup();
  const guest = await req(db, '/api/admin/reservations');
  assert.equal(guest.status, 401);
  const member = await req(db, '/api/admin/reservations', { memberId: 2 });
  assert.equal(member.status, 403);
});

test('管理者は有効な予約だけを開始日順で取得でき、一時停止中の部員も判別できる', async () => {
  const db = setup();
  // 有効（明日〜5日後、一時停止中の部員C）
  db.prepare(
    "INSERT INTO reservations (id, equipment_id, member_id, start_date, end_date, note) VALUES (10, 'CAM01', 3, ?, ?, '撮影会')",
  ).run(day(db, 1), day(db, 5));
  // 有効（今日〜2日後、部員B）→ 開始日が早いので先頭に来る
  db.prepare(
    "INSERT INTO reservations (id, equipment_id, member_id, start_date, end_date) VALUES (11, 'LEN01', 2, ?, ?)",
  ).run(day(db, 0), day(db, 2));
  // 期限切れ（昨日終了）→ 含まれない
  db.prepare(
    "INSERT INTO reservations (id, equipment_id, member_id, start_date, end_date) VALUES (12, 'CAM01', 2, ?, ?)",
  ).run(day(db, -3), day(db, -1));
  // 取り消し済み → 含まれない
  db.prepare(
    "INSERT INTO reservations (id, equipment_id, member_id, start_date, end_date, status, cancelled_at) VALUES (13, 'CAM01', 2, ?, ?, 'cancelled', datetime('now'))",
  ).run(day(db, 6), day(db, 8));

  const res = await req(db, '/api/admin/reservations', { memberId: 1 });
  assert.equal(res.status, 200);
  const list = await res.json();
  assert.equal(list.length, 2);
  assert.equal(list[0].reservation_id, 11);
  assert.equal(list[0].equipment_id, 'LEN01');
  assert.equal(list[0].member_active, true);
  assert.equal(list[1].reservation_id, 10);
  assert.equal(list[1].equipment_id, 'CAM01');
  assert.equal(list[1].member_name, '部員C');
  assert.equal(list[1].member_active, false);
  assert.equal(list[1].note, '撮影会');
});

test('一覧で得た ID を使って管理者が予約を取り消すと、ほかの部員が借りられるようになる', async () => {
  const db = setup();
  // 一時停止中の部員Cが明日〜10日後で予約済み
  db.prepare(
    "INSERT INTO reservations (id, equipment_id, member_id, start_date, end_date) VALUES (20, 'CAM01', 3, ?, ?)",
  ).run(day(db, 1), day(db, 10));

  // 取り消し前: 部員D は 7 日間借りられない（409）
  const before = await req(db, '/api/loans', {
    method: 'POST',
    memberId: 4,
    body: { equipment_ids: ['CAM01'], due_date: day(db, 7) },
  });
  assert.equal(before.status, 409);

  // 管理者が一覧から ID を取得して取り消す
  const listRes = await req(db, '/api/admin/reservations', { memberId: 1 });
  const list = await listRes.json();
  assert.equal(list.length, 1);
  const cancelRes = await req(db, `/api/reservations/${list[0].reservation_id}/cancel`, {
    method: 'POST',
    memberId: 1,
  });
  assert.equal(cancelRes.status, 200);

  // 一覧が空になり、部員D が借りられるようになる
  const afterList = await (await req(db, '/api/admin/reservations', { memberId: 1 })).json();
  assert.equal(afterList.length, 0);
  const afterLoan = await req(db, '/api/loans', {
    method: 'POST',
    memberId: 4,
    body: { equipment_ids: ['CAM01'], due_date: day(db, 7) },
  });
  assert.equal(afterLoan.status, 201);
});

await run('admin-reservations');
