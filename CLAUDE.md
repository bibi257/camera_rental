# CLAUDE.md

部活用の機材貸出 Web アプリの開発ルール。使い方・API・デプロイの手順は `README.md` を正とし、ここには書き写さない。

## 守ること

- このリポジトリは公開。秘密（Discord のシークレット・Webhook URL・`COOKIE_SECRET`）と、部員の名前・Discord ID を、コード・テスト・PR・ログに書かない。
- `ENABLE_DEV_LOGIN` を本番に設定しない。設定すると、誰でも管理者としてログインできる（README「仮ログイン」）。
- 本番の D1 への操作（`--remote`）、Secret の変更、デプロイの設定は、利用者が行う。必要なときは、手順と順番を PR と報告に書く。
- `main` に入ると本番へデプロイされる。列や表を足す変更では、「migration を本番に適用してからマージする」と PR に書く。
- 適用済みの migration は書き換えない。変更は `migrations/` に次の番号で足す。
- 画面の状態は色だけで示さず、文字でも分かるようにする。

## 完了条件

- `npm run typecheck` と `npm test`（Node 24）が成功すること。CI でも同じものが動く。
- 動きを変えたらテストを足す。新しいテストのファイルは、`package.json` の `test` にも足す（足さないと動かない）。
- 仕様・API・設定を変えたら `README.md` も直す。

## PR

- 作業ブランチから `main` へ、下書きにせず Open で出す。マージは利用者が行う。
- 作業の経緯は claude-notes の `logs/`、残りの作業は `todo/camera_rental.md` に書く。
