// 機材の入力の字数上限（src/lib/equipment-create.ts の lengthError）のテスト。
// 実行: npm test（webhook.test.mjs と同じく .ts を直接読む）。

import { registerHooks } from 'node:module';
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

const {
  lengthError,
  tooLong,
  EQUIPMENT_NAME_MAX,
  EQUIPMENT_CATEGORY_MAX,
  EQUIPMENT_NOTE_MAX,
} = await import('../src/lib/equipment-create.ts');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('上限ちょうどは通り、1 字超えると拒否する（名前・種類・備考）', () => {
  assert.equal(lengthError({ name: 'あ'.repeat(EQUIPMENT_NAME_MAX) }), null);
  assert.match(lengthError({ name: 'あ'.repeat(EQUIPMENT_NAME_MAX + 1) }), /名前は 100 字以内/);
  assert.equal(lengthError({ category: 'あ'.repeat(EQUIPMENT_CATEGORY_MAX) }), null);
  assert.match(lengthError({ category: 'あ'.repeat(EQUIPMENT_CATEGORY_MAX + 1) }), /種類は 50 字以内/);
  assert.equal(lengthError({ note: 'あ'.repeat(EQUIPMENT_NOTE_MAX) }), null);
  assert.match(lengthError({ note: 'あ'.repeat(EQUIPMENT_NOTE_MAX + 1) }), /備考は 500 字以内/);
});

test('絵文字（サロゲートペア）は 1 字と数える', () => {
  assert.equal(tooLong('📷'.repeat(EQUIPMENT_NAME_MAX), EQUIPMENT_NAME_MAX), false);
  assert.equal(tooLong('📷'.repeat(EQUIPMENT_NAME_MAX + 1), EQUIPMENT_NAME_MAX), true);
});

test('送られなかった項目・null は確認しない', () => {
  assert.equal(lengthError({}), null);
  assert.equal(lengthError({ note: null }), null);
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
console.log(`equipment-input: ${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
