// Discord 通知（src/lib/webhook.ts）の組み立てと送信のテスト。
// 実行: npm test（Node 24 の型除去で .ts を直接読む。拡張子なしの import は tests/helpers.mjs のフックで .ts に解決する）。

import { createRunner } from './helpers.mjs';
import assert from 'node:assert/strict';

const {
  buildBorrowMessage,
  buildReservationMessage,
  buildPickupMessage,
  buildReservationCancelMessage,
  buildReturnMessage,
  notifyDiscord,
  COLORS,
} = await import('../src/lib/webhook.ts');

const NOW = new Date('2026-12-07T03:00:00Z');
const alice = { name: 'アリス', discord_id: '123456789' };
const bob = { name: 'ボブ', discord_id: null };
const admin = { name: '部長', discord_id: '999' };

const { test, run } = createRunner();
const field = (msg, name) => msg.embeds[0].fields.find((f) => f.name.includes(name));

test('貸出 1 点: content にメンション、Embed に部員・返却予定・機材・備考', () => {
  const msg = buildBorrowMessage(alice, [{ id: 'CAM01', name: 'α7 III', due_date: '2026-12-10', note: '電池2個' }], NOW);
  assert.equal(msg.content, '📷 <@123456789> が α7 III（CAM01）を借りました');
  const [e] = msg.embeds;
  assert.equal(e.title, '貸出');
  assert.equal(e.color, COLORS.borrow);
  assert.equal(e.timestamp, NOW.toISOString());
  assert.equal(field(msg, '部員').value, 'アリス');
  assert.equal(field(msg, '返却予定').value, '**12/10(木)**');
  assert.equal(field(msg, '機材').value, '**α7 III（CAM01）**\n　└ 備考: 電池2個');
});

test('貸出 複数・返却日が同じ: 見出しに日付、機材ごとに備考', () => {
  const msg = buildBorrowMessage(
    bob,
    [
      { id: 'CAM01', name: 'α7 III', due_date: '2026-12-10', note: null },
      { id: 'LEN02', name: '50mm F1.8', due_date: '2026-12-10', note: '前キャップ\nなし' },
    ],
    NOW,
  );
  assert.equal(msg.content, '📷 ボブ が 2 点を借りました');
  assert.equal(field(msg, '返却予定').value, '**12/10(木)**');
  assert.equal(field(msg, '機材').name, '📦 機材（2 点）');
  assert.equal(field(msg, '機材').value, '**α7 III（CAM01）**\n**50mm F1.8（LEN02）**\n　└ 備考: 前キャップ なし');
});

test('貸出 複数・返却日が違う: 行ごとに返却日', () => {
  const msg = buildBorrowMessage(
    alice,
    [
      { id: 'CAM01', name: 'α7 III', due_date: '2026-12-10', note: null },
      { id: 'LEN02', name: '50mm', due_date: '2026-12-12', note: null },
    ],
    NOW,
  );
  assert.equal(field(msg, '返却予定').value, '機材ごと（下記）');
  assert.equal(field(msg, '機材').value, '**α7 III（CAM01）** 〜12/10(木)\n**50mm（LEN02）** 〜12/12(土)');
});

test('メンション記法と Markdown の無効化（plainName）', () => {
  const evil = { name: '<@1>悪_者*', discord_id: 'abc' };
  const msg = buildBorrowMessage(evil, [{ id: 'CAM01', name: '@everyone', due_date: null, note: '<@2> ~~x~~' }], NOW);
  assert.equal(msg.content, '📷 1悪_者* が everyone（CAM01）を借りました');
  assert.equal(field(msg, '部員').value, '1悪\\_者\\*');
  assert.equal(field(msg, '返却予定').value, '未設定');
  assert.equal(field(msg, '機材').value, '**everyone（CAM01）**\n　└ 備考: 2 \\~\\~x\\~\\~');
  assert.ok(!JSON.stringify(msg).includes('<@'));
});

test('機材が多すぎるときはフィールド上限内で「…ほか N 点」', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `CAM${i}`,
    name: `カメラ${i}`,
    due_date: '2026-12-10',
    note: 'あ'.repeat(300),
  }));
  const value = field(buildBorrowMessage(alice, items, NOW), '機材').value;
  assert.ok(value.length <= 1024, `length ${value.length}`);
  assert.match(value, /…ほか \d+ 点$/);
});

test('絵文字の多い備考: 200 字以内は切られず、超えてもサロゲートペアが割れない', () => {
  const under = `a${'📷'.repeat(120)}`; // 121 コードポイント（UTF-16 で 241 単位）
  const msgUnder = buildBorrowMessage(alice, [{ id: 'CAM01', name: 'α7 III', due_date: '2026-12-10', note: under }], NOW);
  const valUnder = field(msgUnder, '機材').value;
  assert.ok(valUnder.isWellFormed());
  assert.equal(valUnder, `**α7 III（CAM01）**\n　└ 備考: ${under}`);

  const over = `a${'📷'.repeat(250)}`; // 251 コードポイント
  const msgOver = buildBorrowMessage(alice, [{ id: 'CAM01', name: 'α7 III', due_date: '2026-12-10', note: over }], NOW);
  const valOver = field(msgOver, '機材').value;
  assert.ok(valOver.isWellFormed());
  assert.equal(valOver, `**α7 III（CAM01）**\n　└ 備考: a${'📷'.repeat(199)}…`);
  assert.ok(valOver.length <= 1024);
});

test('予約: 期間が同じなら見出し、違えば行ごと', () => {
  const one = buildReservationMessage(
    alice,
    [{ id: 'CAM01', name: 'α7 III', start_date: '2026-12-12', end_date: '2026-12-14', note: '撮影会' }],
    NOW,
  );
  assert.equal(one.content, '🗓️ <@123456789> が α7 III（CAM01）を予約しました');
  assert.equal(one.embeds[0].color, COLORS.reserve);
  assert.equal(field(one, '期間').value, '**12/12(土) 〜 12/14(月)**');
  assert.equal(field(one, '機材').value, '**α7 III（CAM01）**\n　└ 備考: 撮影会');

  const many = buildReservationMessage(
    alice,
    [
      { id: 'CAM01', name: 'α7 III', start_date: '2026-12-12', end_date: '2026-12-12', note: null },
      { id: 'LEN02', name: '50mm', start_date: '2026-12-13', end_date: '2026-12-14', note: null },
    ],
    NOW,
  );
  assert.equal(many.content, '🗓️ <@123456789> が 2 点を予約しました');
  assert.equal(field(many, '期間').value, '機材ごと（下記）');
  assert.equal(field(many, '機材').value, '**α7 III（CAM01）** 12/12(土)\n**50mm（LEN02）** 12/13(日) 〜 12/14(月)');
});

test('受け取り', () => {
  const msg = buildPickupMessage(alice, { id: 'CAM01', name: 'α7 III', due_date: '2026-12-14', note: null }, NOW);
  assert.equal(msg.content, '📷 <@123456789> が予約していた α7 III（CAM01）を受け取りました');
  assert.equal(msg.embeds[0].color, COLORS.pickup);
  assert.equal(field(msg, '返却予定').value, '**12/14(月)**');
  assert.equal(field(msg, '機材').value, '**α7 III（CAM01）**');
});

test('予約の取り消し: 本人と管理者', () => {
  const item = { id: 'CAM01', name: 'α7 III' };
  const self = buildReservationCancelMessage(alice, item, { start_date: '2026-12-12', end_date: '2026-12-14' }, null, NOW);
  assert.equal(self.content, '🗓️ <@123456789> の α7 III（CAM01）の予約を取り消しました');
  assert.equal(self.embeds[0].color, COLORS.cancel);
  assert.equal(field(self, '期間').value, '~~12/12 〜 12/14~~');
  assert.equal(field(self, '管理者'), undefined);

  const byAdmin = buildReservationCancelMessage(alice, item, { start_date: '2026-12-12', end_date: '2026-12-12' }, admin, NOW);
  assert.equal(byAdmin.content, '🗓️ <@123456789> の α7 III（CAM01）の予約を取り消しました（管理者 <@999>）');
  assert.equal(field(byAdmin, '期間').value, '~~12/12~~');
  assert.equal(field(byAdmin, '管理者').value, '部長');
});

test('返却', () => {
  const msg = buildReturnMessage(alice, { id: 'CAM01', name: 'α7 III' }, NOW);
  assert.equal(msg.content, '↩️ <@123456789> が α7 III（CAM01）を返却しました');
  assert.equal(msg.embeds[0].color, COLORS.return);
  assert.equal(field(msg, '機材').value, '**α7 III（CAM01）**');
});

test('notifyDiscord: content と embeds、allowed_mentions を送る', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };
  const msg = buildReturnMessage(alice, { id: 'CAM01', name: 'α7 III' }, NOW);
  await notifyDiscord({ DISCORD_WEBHOOK_URL: 'https://example.invalid/hook' }, msg);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { ...msg, allowed_mentions: { parse: ['users'] } });
});

test('notifyDiscord: 失敗しても例外を投げず、URL をログに出さない', async () => {
  const logs = [];
  const origError = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed https://secret.invalid/hook');
    };
    await notifyDiscord({ DISCORD_WEBHOOK_URL: 'https://secret.invalid/hook' }, buildReturnMessage(bob, { id: 'X', name: 'x' }, NOW));
    globalThis.fetch = async () => new Response(null, { status: 500 });
    await notifyDiscord({ DISCORD_WEBHOOK_URL: 'https://secret.invalid/hook' }, buildReturnMessage(bob, { id: 'X', name: 'x' }, NOW));
    // URL が未設定なら何もしない。
    await notifyDiscord({}, buildReturnMessage(bob, { id: 'X', name: 'x' }, NOW));
  } finally {
    console.error = origError;
  }
  assert.equal(logs.length, 2);
  assert.ok(logs.every((line) => !line.includes('secret')));
});

await run('webhook');
