// 一時的な機材の作成者ごとの上限（src/lib/equipment-create.ts の creatorLimit）のテスト。
// 実行: npm test
// 0001〜0007 を :memory: DB に適用し、D1 の一部（prepare / bind / first / all / run）を node:sqlite で真似て呼ぶ。

import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
      throw err;
    }
  },
});

const { insertEquipmentAutoId, LIMIT_REACHED } = await import('../src/lib/equipment-create.ts');

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', 'migrations');

// D1Database のうち、このテストで使う部分だけを node:sqlite で真似る。
function d1(db) {
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return { prepare: (sql) => statement(sql) };
}

const MEMBER = 1;
const MAX = 3;

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
  }
  db.exec("INSERT INTO members (id, name) VALUES (1, '部員A'), (2, '部員B');");
  return db;
}

function today(db) {
  return db.prepare("SELECT date('now', '+9 hours') AS d").get().d;
}

function day(db, n) {
  return db.prepare("SELECT date('now', '+9 hours', ?) AS d").get(`${n} days`).d;
}

function create(db, memberId = MEMBER) {
  return insertEquipmentAutoId(d1(db), {
    name: '持ち込みレンズ',
    category: 'その他',
    note: null,
    referenceUrl: null,
    temporary: true,
    createdBy: memberId,
    creatorLimit: { max: MAX, today: today(db) },
  });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('上限までは作れ、上限に達すると LIMIT_REACHED を返して追加しない', async () => {
  const db = setup();
  for (let i = 0; i < MAX; i++) assert.notEqual(await create(db), LIMIT_REACHED);
  assert.equal(await create(db), LIMIT_REACHED);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM equipment WHERE created_by = 1').get().n, MAX);
});

test('ほかの部員の機材は数えない', async () => {
  const db = setup();
  for (let i = 0; i < MAX; i++) await create(db, 2);
  assert.notEqual(await create(db), LIMIT_REACHED);
});

test('本人が消せない機材（取り消した予約の履歴だけが残る）は数えない', async () => {
  const db = setup();
  const stuck = await create(db);
  db.prepare(
    "INSERT INTO reservations (equipment_id, member_id, start_date, end_date, status, cancelled_at) VALUES (?, 1, ?, ?, 'cancelled', datetime('now'))",
  ).run(stuck.id, day(db, 2), day(db, 3));
  for (let i = 0; i < MAX; i++) assert.notEqual(await create(db), LIMIT_REACHED);
  assert.equal(await create(db), LIMIT_REACHED);
});

test('貸出中・有効な予約がある機材は数える', async () => {
  const db = setup();
  const lent = await create(db);
  db.prepare('INSERT INTO loans (equipment_id, member_id) VALUES (?, 1)').run(lent.id);
  const reserved = await create(db);
  db.prepare('INSERT INTO reservations (equipment_id, member_id, start_date, end_date) VALUES (?, 1, ?, ?)')
    .run(reserved.id, day(db, 2), day(db, 3));
  assert.notEqual(await create(db), LIMIT_REACHED);
  assert.equal(await create(db), LIMIT_REACHED);
});

test('同時に送っても上限を超えない（数えることと追加が 1 つの文）', async () => {
  const db = setup();
  const results = await Promise.all(Array.from({ length: MAX + 3 }, () => create(db)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM equipment WHERE created_by = 1').get().n, MAX);
  assert.ok(results.includes(LIMIT_REACHED));
});

test('creatorLimit を指定しなければ上限はない（管理者）', async () => {
  const db = setup();
  for (let i = 0; i < MAX + 2; i++) {
    const row = await insertEquipmentAutoId(d1(db), {
      name: '機材', category: 'その他', note: null, referenceUrl: null, temporary: true, createdBy: MEMBER,
    });
    assert.ok(row && row !== LIMIT_REACHED);
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}`);
    console.log(err);
  }
}
console.log(`temporary-limit: ${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
