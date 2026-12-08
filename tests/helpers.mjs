// テスト共通の処理。.ts を直接読むテスト（webhook・equipment-input・temporary-limit・session-key）で使う。
// 実行: 各テストファイルの先頭で import する（npm test）。

import { registerHooks } from 'node:module';

// 拡張子なしの相対 import（src/ の .ts どうしの import）を .ts に解決する。
// Node の型除去で .ts を直接読むため。このファイルを import した時点で登録される。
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

// 簡易テストランナー。test(name, fn) で登録し、最後に run(label) で順に実行する。
// 1 件でも失敗したら終了コード 1。
export function createRunner() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });
  const run = async (label) => {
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
    console.log(`${label}: ${tests.length - failed}/${tests.length} passed`);
    if (failed > 0) process.exit(1);
  };
  return { test, run };
}
