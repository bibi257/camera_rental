// セッション Cookie の鍵（src/lib/auth-cookie.ts の sessionSecret）のテスト。
// 実行: npm test
// 仮ログインが有効な環境（プレビュー・ローカル）で発行した Cookie が、本番では通らないことを確かめる。

import { createRunner } from './helpers.mjs';
import assert from 'node:assert/strict';

const { sessionSecret, signSession, verifySession } = await import('../src/lib/auth-cookie.ts');

const SECRET = 'same-secret-for-test';
const prod = { COOKIE_SECRET: SECRET };
const preview = { COOKIE_SECRET: SECRET, ENABLE_DEV_LOGIN: '1' };

const { test, run } = createRunner();

test('本番の鍵は COOKIE_SECRET のまま（既存のログインは切れない）', () => {
  assert.equal(sessionSecret(prod), SECRET);
});

test('同じ COOKIE_SECRET でも、プレビューで発行した Cookie は本番で通らない', async () => {
  const token = await signSession(1, sessionSecret(preview));
  assert.equal(await verifySession(token, sessionSecret(prod)), null);
  assert.equal((await verifySession(token, sessionSecret(preview)))?.memberId, 1);
});

test('本番で発行した Cookie はプレビューでも通らない', async () => {
  const token = await signSession(1, sessionSecret(prod));
  assert.equal(await verifySession(token, sessionSecret(preview)), null);
});

test('COOKIE_SECRET が空なら空のまま返し、署名は設定ミスとして例外になる', async () => {
  assert.equal(sessionSecret({ COOKIE_SECRET: '', ENABLE_DEV_LOGIN: '1' }), '');
  await assert.rejects(signSession(1, sessionSecret({ COOKIE_SECRET: '', ENABLE_DEV_LOGIN: '1' })), /COOKIE_SECRET/);
});

await run('session-key');
