# camera_rental

部活用の機材貸出 Web アプリです。機材の貸出・返却の管理を行うことを目的としています。

> 開発中です。DB と API、Discord OAuth ログイン、利用者向け画面、Discord 通知、管理 API と管理画面（`/admin.html`）は実装済みです。

## 概要

- 部員が機材の貸出状況を確認し、貸出を管理できる Web アプリ
- 貸出・返却を Discord Webhook で通知する（実装済み）
- 認証は Discord OAuth（部のサーバー所属とロールで判定）

## 使い方（マニュアル）

部員と管理者向けの操作説明です。URL は https://camera-rental.tdu-photoclub.workers.dev です。

### ログイン

1. 「Discord でログイン」を押し、Discord で許可します。
2. 部の Discord サーバーに参加しているアカウントで入ってください（部員ロールを必須にしている場合は、そのロールも必要です）。初めてログインすると、部員として自動で登録されます。
3. 管理者ロールを持つ人は、ヘッダーに「管理」リンクが出ます。ロールの変更は、次にログインし直したときに反映されます。

ログインできないときは、画面のメッセージに従ってください。「一時停止されています」「利用できません」と出た場合は管理者に確認してください。

### 借りる

1. 「機材一覧」で借りたい機材をタップして選びます（一度に 10 点まで）。1 点だけなら、カードの「1点だけ借りる」でも始められます。
2. 画面下の「詳細を入力する」を押します。
3. 「貸出の詳細」で次を入力します。
   - 借りる日: 空欄なら今すぐ借ります。
   - 返却日: 既定は 7 日後です。「+1日」「+3日」「1週間」で変えられます。借りる日から 30 日以内です。
   - 備考: 任意、200 字まで。部員全員が見られます。
4. 「N点借りる」を押します。借りた機材は「自分が借りている機材」に出ます。

### 予約する

借りる手順 3 で、借りる日に未来の日付（60 日先まで）を選ぶと予約になり、ボタンが「N点予約する」に変わります。貸出中・返却超過・予約ありの機材は、今は借りられないので予約だけできます。

予約は「予約」欄に出ます。借りる日になったら「受け取る」を押すと貸出に変わります。不要になったら「取り消す」を押してください。

### 返却する・返却日を変える

- 「自分が借りている機材」の「返却する」を押すと返却されます。
- 「返却日を変更」で返却日を変えられます（今日から 30 日以内）。返却日が未設定の貸出では「返却日を設定」と表示されます。
- 返却日を過ぎると「返却超過」と表示されます。

### 一時的な機材（一覧にない物を借りる）

一覧にない機材や私物の貸し借りは、「一時的な機材を追加」から名前（と備考）を入れて「登録する」を押します。登録するとすぐ「貸出の詳細」が開きます。

- 返却すると自動で消えます（ほかの予約が残っている場合は残ります）。
- 登録だけして借りなかったものや、受け取らずに期限が切れた予約のものは自動では消えません。不要なら、機材一覧のその機材の「削除」で消してください（自分が登録したものだけ）。
- 使用中・未使用の一時的な機材は 1 人 10 点までです。

### 状態の見方

色は補助です。判断は文字で行ってください。

- 貸出可能（緑）: 借りられます。カードに「次の予約」が出ている場合は、その開始日の前日まで借りられます。
- 貸出中（黄）: 誰かが借りています。予約はできます。
- 返却超過（橙）: 返却日を過ぎても返却されていません。予約はできます。
- 予約あり: 今日が誰かの予約期間（受け取り待ちの予約）に入っています。今は借りられず、予約だけできます。
- 修理中・廃棄（破線の灰色）: 借りられません。
- 「借りられません」: 管理者がその人の貸出を制限している機材です。

### 管理者向け（管理画面）

ヘッダーの「管理」から開きます。各節は「閉じる／開く」で畳めます。

- 貸出中の機材: 返却予定日・返却超過と備考を確認でき、返し忘れなどは「代理返却」で返却できます。
- 有効な予約: 全部員の有効な予約（一時停止中の部員の予約も含む）を確認でき、「予約を取り消す」で取り消せます。
- 機材管理:
  - 「機材を追加」で登録します。欄は ID（空欄なら自動）、名前、種類、備考、参照URL、写真（「写真を選ぶ」）です。追加した機材は「貸出可能」になります。
  - 既存の機材は「編集する」を開いて、状態（修理中・廃棄など）や内容を変えて「保存する」を押します。写真は「写真を選ぶ」「写真を差し替える」「画像を削除」で扱います。
  - 「この機材を削除」は貸出中・予約ありの機材には使えません。削除すると履歴も消えます。
- 種類の管理: ↑↓ で利用者画面の並び順を変えます。種類を削除すると、その機材は「その他」に移り、その種類に付けた「借りられないようにする」の設定も外れます。必要なら機材ごとに付け直してください。
- 部員管理:
  - 「部員を追加」で Discord ID と名前を入れて先に登録できます。Discord ID は、Discord の開発者モードをオンにしてプロフィールのメニューの「ユーザーIDをコピー」で取得します。
  - 「一時停止する」でログインと貸出をすぐ止め、「再開する」で戻します。管理者ロールを外した人の権限をすぐ止めたいときも、これを使います。
  - 「一覧から削除」で部員を外します。貸出中の機材がある部員は、先に返却しないと削除できません。削除すると有効な予約は取り消されます（貸出の記録は残ります）。削除した人は同じアカウントで入り直してもログインできません。戻すときは「部員を追加」で同じ Discord ID を登録します。
  - 自分自身は一時停止・削除できません。
  - 「借りられないようにする」で、その部員が特定の機材や種類を借りられないようにします。「解除」で戻します。

## 技術構成

- **Cloudflare Workers**（TypeScript）
- **Hono**（API ルーティング）
- **Cloudflare D1**（SQLite 互換のデータベース）
- フロントエンド: フレームワークなしの HTML / CSS / JavaScript を Workers の静的アセット機能で配信

## 前提

- [Node.js](https://nodejs.org/)（LTS 推奨）
- npm
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/)（`devDependencies` に含まれるため、`npm install` で導入されます）

## ローカル起動

```bash
npm install
npx wrangler dev
```

起動後、ブラウザで表示された URL（通常 `http://localhost:8787`）を開きます。
`/api/health` にアクセスすると `{"ok":true}` が返ります。

型チェックは次のコマンドで行えます。

```bash
npm run typecheck
```

## D1 データベースの作成

次のいずれかの方法で D1 データベース `camera-rental-db` を作成します。

- **ダッシュボード**: Cloudflare ダッシュボード → Storage & Databases → D1 → Create database（名前: `camera-rental-db`）
- **CLI**: `npx wrangler d1 create camera-rental-db`

作成後に表示される `database_id` を、リポジトリ直下の `wrangler.toml` の次の行に書き換えてください。

```toml
[[d1_databases]]
database_id = "7792801b-44f0-4082-893f-def21f4850fd"
```

現在の `wrangler.toml` には、作成済み（2026-12-03）の `camera-rental-db` の ID が入っています。D1 を作り直した場合は、新しい ID に差し替えてください。差し替えずに別アカウント等へデプロイすると、データベース接続が正しく動作しません。

## データベース

スキーマは `migrations/` の SQL で管理します。未適用のものは、下記の適用コマンドで番号順にまとめて適用されます。

| ファイル | 内容 |
| --- | --- |
| `0001_init.sql` | 部員・機材・貸出の表と、二重貸出防止の一意インデックス |
| `0002_equipment_image.sql` | 機材画像の列（`image_data` / `image_type`）。既存の `location` 列は残すが、画面と API では使わない |
| `0003_loan_details.sql` | 返却予定日・備考・予約（`reservations`）と、期間の重なりを止めるトリガー T1〜T9 |
| `0004_member_admin.sql` | 部員の論理削除（`deleted_at`）と貸出禁止（`member_bans`、トリガー T10・T11） |
| `0005_categories.sql` | 種類の台帳（`categories`）。並び順を持つ |
| `0006_equipment_reference_url.sql` | 機材の参照URL（`reference_url`） |
| `0007_temporary_equipment.sql` | 部員が作る一時的な機材（`temporary` / `created_by`） |

マイグレーションの適用:

```bash
# ローカル（.wrangler 配下のローカル D1 へ適用）
npx wrangler d1 migrations apply camera-rental-db --local

# 本番（Cloudflare 上の D1 へ適用）
npx wrangler d1 migrations apply camera-rental-db --remote
```

シードデータ（部員・機材のサンプル）は **ローカル開発専用** です。本番には投入しないでください。

```bash
npx wrangler d1 execute DB --local --file seeds/local.sql
```

二重貸出防止のテストは次のコマンドで実行できます（追加依存なし、Node 24 の `node:sqlite` を使用）。

```bash
npm test
```

## Secret（秘密情報）

次の値は Secret として設定します。**値をリポジトリや README に書かないでください。**

| 名前 | 用途 |
| --- | --- |
| `DISCORD_CLIENT_SECRET` | Discord OAuth のクライアントシークレット |
| `COOKIE_SECRET` | セッション Cookie の署名用シークレット |
| `DISCORD_WEBHOOK_URL` | 通知先 Discord Webhook の URL |
| `DISCORD_CLIENT_ID` | Discord アプリのクライアント ID |
| `DISCORD_GUILD_ID` | 対象の Discord サーバー（ギルド）ID |
| `ADMIN_ROLE_ID` | 管理者ロールの ID |
| `MEMBER_ROLE_ID` | 部員ロールの ID（任意。未設定なら部員ロールのチェックをしない） |

設定方法（CLI の例）:

```bash
npx wrangler secret put DISCORD_CLIENT_SECRET
```

ローカル開発で使う場合は `.dev.vars` に記述します（`.dev.vars` は `.gitignore` 済みのため、コミットされません）。

## 環境変数

本番の設定値は、Discord 関連の ID も含めて、すべて上記の Secret（Worker の Variables and Secrets）で設定します。`wrangler.toml` の本番の設定には書きません。

例外は次の 2 つです。

| 書く場所 | 名前 | 内容 |
| --- | --- | --- |
| `wrangler.toml` の `[previews.vars]`（プレビューだけ） | `ENABLE_DEV_LOGIN = "1"` | 仮ログインを有効にする。**本番には設定しない**（下記「仮ログイン（dev-login）」） |
| `.dev.vars`（ローカルだけ） | `ENABLE_DEV_LOGIN=1` と、上記の Secret の値 | ローカルで試すときに使う |

## Cloudflare へのデプロイ

GitHub リポジトリを Cloudflare ダッシュボードからインポートしてデプロイします。**順序が重要です**: インポートすると即座にビルドとデプロイが走るため、先に D1 の作成と `database_id` の差し替えを済ませてください。プレースホルダのままインポートすると初回デプロイが失敗します。

1. 上記の **D1 データベース** を作成し、`wrangler.toml` の `database_id` を実際の ID に差し替えて、`main` ブランチへ反映（push）する
2. Cloudflare ダッシュボードで **Workers & Pages** → **Create** → **Import a repository** を選び、この GitHub リポジトリを選択する
3. Worker 名は `camera-rental` とする（`wrangler.toml` の `name` と一致させる）
4. ビルド設定はデフォルトのまま（ビルドコマンドは不要、デプロイコマンドは `npx wrangler deploy`）
5. Worker の **Settings** → **Variables and Secrets** で、上記の Secret を登録する
6. Worker の **Settings** → **Domains & Routes** で **Version URLs** を無効にする（理由は下記「仮ログイン（dev-login）」）
7. プレビューを使う場合は、Worker の **Previews** の設定で、プレビュー用の Secret `COOKIE_SECRET` を**本番と別の値で**登録する（未設定だとプレビューの仮ログインが 500 になる）
8. デプロイ完了後、表示された URL にアクセスして `機材貸出` のページが表示されることを確認する

## 認証

Discord OAuth でログインします。流れは次のとおりです。

1. `GET /auth/login` … `state` を署名付き Cookie（`oauth_state`、10 分）に保存し、Discord の認可画面へ 302 でリダイレクト（scope: `identify guilds.members.read`）
2. Discord がブラウザを `GET /auth/callback?code=...&state=...` へ戻す
3. `state` が Cookie と一致しなければエラー画面
4. 認可コードをアクセストークンに交換し、`DISCORD_GUILD_ID` のサーバーのメンバー情報を取得する
5. サーバーに参加していなければエラー画面（「部のサーバーに参加しているアカウントでログインしてください」）
6. `MEMBER_ROLE_ID` が設定されている場合のみ、`MEMBER_ROLE_ID` も `ADMIN_ROLE_ID` も持っていなければエラー画面（「部員ロールがありません。管理者に確認してください」）。`MEMBER_ROLE_ID` が空ならロールチェックはせず、サーバー参加者なら通す
7. `members` を `discord_id` で検索し、あれば `name` と `is_admin` を更新、なければ新規作成。`is_active = 0` の部員はログインさせない（「このアカウントは一時停止されています。管理者に確認してください。」）
8. セッション Cookie（30 日）を発行して `/` へ 302

`/auth/login` と `/auth/callback` は、`DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` / `DISCORD_GUILD_ID` / `ADMIN_ROLE_ID` / `COOKIE_SECRET` のいずれかが未設定だと「サーバー設定が未完了です」を返します（`MEMBER_ROLE_ID` は任意で、空なら部員ロールのチェックをしません）。OAuth の途中で起きた失敗は、すべて日本語のエラー画面（トップへ戻るリンク付き）で返します。

**Discord 側の設定（Developer Portal の OAuth2 → Redirects）**: 次の 2 つを登録します。

- 本番: `https://camera-rental.tdu-photoclub.workers.dev/auth/callback`（`redirect_uri` はアクセスしたホストから作るので、本番の URL と一致させる）
- ローカル: `http://localhost:8787/auth/callback`

ローカルで試すときは、`.dev.vars` に `DISCORD_CLIENT_SECRET` と `COOKIE_SECRET` を書き、`http://localhost:8787/auth/login` を開きます。

## 仮ログイン（dev-login）

`POST /auth/dev-login` で、Discord を使わずにログインできます。`{ "role": "admin" }` か `{ "role": "member" }` で、その環境の DB の仮ユーザー（`discord_id` が `dev-admin` / `dev-member`）としてログインします。`{ "member_id": 1 }` で既存の部員としてもログインできます。

- **有効になるのは `ENABLE_DEV_LOGIN=1` のときだけです。** それ以外は 404 を返します。
- ローカルは `.dev.vars` に、プレビューは `wrangler.toml` の `[previews.vars]` に書いています。
- **本番には、`[vars]`・Secret・ダッシュボードのどれでも設定しないでください。** 本番で誰でも管理者としてログインできてしまいます。
- ホスト名では判定しません。本番の版にも `<版 ID の先頭 8 桁>-camera-rental.tdu-photoclub.workers.dev` の形の Version URL があり、プレビューの URL と見分けがつかないうえ、本番の DB につながるためです。古い版の Version URL は古いコードのまま動くので、Cloudflare の Worker の **Settings** → **Domains & Routes** で **Version URLs** を無効にしておきます。
- 仮ログインが有効な環境では、セッション Cookie の署名に `COOKIE_SECRET` とは別の鍵を使います（`src/lib/auth-cookie.ts` の `sessionSecret`）。このしくみが入った後のコードで動くプレビューなら、発行した Cookie は本番では通りません。
- ただし、このしくみより前のコードで動く古いプレビューや、古い本番の版の Version URL は、`COOKIE_SECRET` そのもので署名します。プレビューの `COOKIE_SECRET` が本番と同じ値だと、そこで仮ログインして得た Cookie は本番でも 30 日間通ります。そのため、**プレビューの `COOKIE_SECRET` は本番と別の値にしてください**（コードで鍵を分けているのは、その保険です）。古いプレビューや Version URL が使われた可能性があるときは、本番の `COOKIE_SECRET` を作り直して、既存のログインをすべて無効にします（部員は全員ログインし直しになります）。

**プレビュー**は、`main` 以外のブランチを push したときに Workers Builds が作る環境です（Worker Previews。プレビュー用のデプロイコマンドは `npx wrangler preview`）。URL は PR の Cloudflare のコメントか、ダッシュボードの Worker の **Previews** で確認します。本番とは別の DB（`[[previews.d1_databases]]`）を使い、本番の Secret は引き継ぎません。仮ログインのため、プレビューにも `COOKIE_SECRET` を本番と別の値で設定します（Worker の **Previews** の設定。未設定だと仮ログインは 500 で「COOKIE_SECRET が未設定です」と返します）。プレビューでは管理者としてもログインできるので、プレビューの URL は部外に出さないでください。

## API

すべて JSON で応答します。エラー時は `{ "error": "..." }` を返します。ログインが必要な API は、署名付きセッション Cookie（`session`）で認証します。

| メソッド | パス | 認証 | 内容 |
| --- | --- | --- | --- |
| GET | `/api/health` | 不要 | 動作確認（`{"ok":true}`） |
| GET | `/api/me` | 要 | 自分の `id` / `name` / `is_admin` |
| POST | `/auth/logout` | 不要 | セッション Cookie を消す |
| POST | `/auth/dev-login` | 不要 | `{ "role": "admin" }` / `{ "role": "member" }` で仮ユーザーとして、`{ "member_id": 1 }` で指定部員としてログイン（**ローカルとプレビューだけ**。上記「仮ログイン（dev-login）」） |
| GET | `/api/equipment` | 要 | 機材一覧（id 順）。`?category=` で絞り込み。`status` は `available` / `lent` / `overdue` / `reserved` / `repair` / `retired`。`has_image`（真偽値）で画像の有無を返す（画像本体は含まない） |
| GET | `/api/equipment/:id/image` | 要 | 機材の画像をバイナリで返す（`Content-Type` は保存時の形式）。`Cache-Control: private, no-cache`。画像がなければ 404 |
| GET | `/api/categories` | 要 | 種類の一覧（重複なし、管理画面で決めた並び順） |
| POST | `/api/loans` | 要 | `{ "equipment_ids": ["CAM01"], "due_date": "YYYY-MM-DD", "note"?: "..." }` で借りる（201。単体 `{ "equipment_id": "CAM01" }` 形式は互換用）。修理中・廃棄済み・貸出中・予約と重なる場合は 409 |
| POST | `/api/loans/:id/return` | 要 | 自分の未返却の貸出を返却する。他人の貸出は 403 |
| GET | `/api/loans/mine` | 要 | 自分の貸出中一覧（借りた順） |
| PATCH | `/api/loans/:id` | 要 | 貸出中の返却予定日・備考を変える（借りた本人か管理者）。延長が予約と重なると 409 |
| POST | `/api/equipment/temporary` | 要 | `{ name, note? }` で一時的な機材を作る（201）。種類は「その他」に固定。**管理者以外は 1 人 10 点まで**（超えると 409）。数えるのは、自分が作った一時的な機材のうち、貸出中・有効な予約がある・まだ一度も使っていないもの（貸出・予約の履歴だけが残り本人が消せないものは数えない。そうした機材は管理者が削除できる） |
| DELETE | `/api/equipment/temporary/:id` | 要 | 一時的な機材を削除（作成者本人と管理者だけ）。貸出中・予約ありは 409。作成者本人は貸出・予約の履歴があると 409 |
| GET | `/api/equipment/:id/schedule` | 要 | 機材の貸出・予約の予定 |
| POST | `/api/reservations` | 要 | 予約する。期間が重なると 409 |
| POST | `/api/reservations/:id/cancel` | 要 | 予約を取り消す（予約者本人か管理者） |
| POST | `/api/reservations/:id/pickup` | 要 | 予約した機材を受け取る（貸出に切り替える） |
| GET | `/api/reservations/mine` | 要 | 自分の予約一覧 |

管理 API は**すべて管理者（`is_admin`）だけ**が使えます。管理者でなければ 403 を返します。

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/api/admin/members` | 部員一覧（id 順）。`{ id, discord_id, name, is_admin, is_active, created_at }` |
| POST | `/api/admin/members` | 部員を追加する |
| DELETE | `/api/admin/members/:id` | 部員を削除する（論理削除。履歴は残す）。貸出中の機材があると削除できない。有効な予約は取り消す |
| POST | `/api/admin/members/:id/bans` | 機材または種類の貸出禁止を加える |
| DELETE | `/api/admin/members/:id/bans/:banId` | 貸出禁止を外す |
| PATCH | `/api/admin/members/:id` | `{ name?, is_active? }` の部分更新。`is_active` で有効／無効を切り替える。存在しなければ 404、真偽値でなければ 400、**自分自身を無効化しようとすると 400** |
| GET | `/api/admin/loans` | 貸出中の一覧（返却超過を先頭に借りた順）。`{ loan_id, equipment_id, equipment_name, member_id, member_name, borrowed_at, due_date, note, days_left, overdue }` |
| POST | `/api/admin/loans/:id/return` | 管理者による代理返却。存在しなければ 404、返却済みなら 409。`returned_by_member_id` は操作した管理者。通知は借りていた人を主語にする |
| GET | `/api/admin/reservations` | 有効な予約（返却日が今日以降）の一覧（開始日の早い順）。`{ reservation_id, equipment_id, equipment_name, member_id, member_name, member_active, start_date, end_date, note, created_at }` |
| POST | `/api/admin/equipment` | `{ id, name, category, note? }` で機材を追加（201）。`id` は半角英数字と `-` `_` の 1〜32 文字、`name` / `category` は必須、重複 ID は 409 |
| PATCH | `/api/admin/equipment/:id` | `{ name?, category?, condition?, note? }` の部分更新。`condition` は `available` / `repair` / `retired`、`name` / `category` を空にすると 400、存在しなければ 404 |
| PUT | `/api/admin/equipment/:id/image` | 画像の登録・差し替え。ボディは画像の生バイナリ。`Content-Type` は `image/jpeg` / `image/png` / `image/webp` のいずれか（それ以外は 400）。1MB 以下（超えると 400）。中身の先頭バイト（マジックナンバー）が `Content-Type` と一致しなければ 400。存在しなければ 404。成功は `{ "ok": true }` |
| DELETE | `/api/admin/equipment/:id/image` | 画像を削除する（画像がなくても成功）。存在しなければ 404。成功は `{ "ok": true }` |
| DELETE | `/api/admin/equipment/:id` | 機材を削除する（通常・一時的とも）。貸出中・有効な予約があると 409。履歴と貸出禁止も一緒に消える |
| DELETE | `/api/admin/categories/:name` | 種類を台帳から消す |
| PUT | `/api/admin/categories/order` | 種類の並び順を保存する |

- 機材の**名前は 100 字、種類は 50 字、備考は 500 字まで**です（絵文字も 1 字と数える）。超えると 400。機材の追加・更新・一時的な機材の作成で共通です（`src/lib/equipment-create.ts`）。
- 廃棄は `condition: "retired"` で表します（履歴を残したまま貸出対象から外せます）。
- `condition` は全 API で `available`（良好）/ `repair` / `retired` に統一しています。
- 管理 API の `is_admin` / `is_active` は真偽値で返します。
- 保管場所（`location`）は API のレスポンスからも入力からも外しました。送られても無視されます（機材の追加・更新の対象にはなりません）。
- 画像は D1 の BLOB（`image_data`）に保存します（R2 は使いません）。画面で長辺 1024px 以下・JPEG 品質 0.85 に縮小してから送るため、通常は数百 KB 以下になります。

## Discord 通知

貸出と返却が成功したときに、Discord の Webhook へ通知を送ります。通知文の例は次のとおりです。

メンションあり（`discord_id` あり）:

```
📷 <@123456789012345678> が CAM01（Nikon Z6）を借りました
↩️ <@123456789012345678> が CAM01（Nikon Z6）を返却しました
```

メンションなし（`discord_id` なし。名前で表示）:

```
📷 テスト部員A が CAM02（Canon EOS R）を借りました
↩️ テスト部員A が CAM02（Canon EOS R）を返却しました
```

- 借りた部員に `discord_id` があれば `<@ID>` でメンションし、なければ `members.name` をそのまま出します。
- 返却の通知は「借りていた人」を主語にします（返却を処理した人は文に含めません）。
- 通知は応答の後で送り（`waitUntil`）、応答を待たせません。
- `DISCORD_WEBHOOK_URL`（Secret）が未設定なら、何もせず通知しません。ローカルでは `.dev.vars` に書けば送られます。
- 通知の送信は 5 秒でタイムアウトします。Discord 側のエラーや通信失敗があっても、貸出・返却は成功扱い（201 / 200）のままです。失敗の状態（HTTP ステータスや例外の種類）だけを Worker のログに残し、Webhook URL はログに出しません。

Cookie の属性は HttpOnly / Secure / SameSite=Lax / Path=/ / Max-Age 30 日です。ローカル（`http://localhost`）でも Secure 付きで発行するため、Secure Cookie を扱えないブラウザでは動作しない場合があります。

## 画面

フレームワークなしの HTML / CSS / JavaScript で、`public/` に置いています。

- `index.html` … 骨組み。未ログイン時は「Discordでログイン」ボタン（`/auth/login`）を表示
- `app.js` … `/api/me` でログイン状態を確認し、自分の貸出中・種類フィルタ・機材一覧を描画。「借りる」「返却する」「ログアウト」を行う
- `style.css` … スマホ優先のスタイル（ダークモードはなし）
- `admin.html` / `admin.js` … 管理画面。管理者でなければ「管理者権限がありません」とトップへのリンクだけを出す。節は「貸出中の機材」「機材管理」「種類の管理」「部員管理」の 4 つ（操作は「使い方（マニュアル）」を参照）。トップ画面のヘッダーの「管理」リンクは管理者にだけ表示する
- 機材の画像: 管理画面の編集カードでファイルを選ぶと、ブラウザで縮小してから PUT します。画像があるカードは上部に画像を表示します（`app.js`）。画像の読み込みに失敗した場合は画像を出しません。
- 画像はブラウザにキャッシュさせないため、差し替えは次の表示で反映されます。

表示のルール:

- 状態バッジは 貸出可能（緑）／貸出中（黄）／返却超過（橙）／修理中・廃棄（破線の灰色）。赤は使わず、色と文字の両方で区別する
- 貸出日時は UTC で保存されているため、画面では JST に変換して「12/4 15:30」の形で表示する
- API から来た文字列は `textContent` で描画する（`innerHTML` には入れない）

## ディレクトリ構成

```
.
├── public/          # 静的アセット（HTML / CSS）
├── src/index.ts     # Hono アプリ（Workers のエントリーポイント）
├── migrations/      # D1 のマイグレーション SQL 置き場
├── wrangler.toml    # Workers / D1 / アセットの設定
└── package.json
```
