// Workers のバインディング・環境変数と、アプリ共通の型。

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  // セッション Cookie の署名用シークレット（本番は Secret、ローカルは .dev.vars）。
  COOKIE_SECRET: string;
  // "1" のときだけ /auth/dev-login を有効にする。ローカル（.dev.vars）とプレビュー（wrangler.toml の [previews.vars]）だけで設定する。
  // 本番には [vars]・Secret・ダッシュボードのどれでも設定しない。詳しくは README の「仮ログイン（dev-login）」。
  ENABLE_DEV_LOGIN?: string;
  // Discord OAuth（Worker の Secret で設定）。値は未設定の可能性があるので、使う前に存在を確認する。
  DISCORD_CLIENT_ID: string;
  DISCORD_GUILD_ID: string;
  // 部員ロールの ID。空または未設定なら部員ロールのチェックをしない（ギルドメンバーであれば通す）。
  MEMBER_ROLE_ID?: string;
  ADMIN_ROLE_ID: string;
  // Secret。ログや画面に出さないこと。
  DISCORD_CLIENT_SECRET: string;
  // Secret。通知先 Webhook の URL。未設定なら通知しない。ログに出さないこと。
  DISCORD_WEBHOOK_URL?: string;
};

// members 行に対応する型。SQLite のフラグ列（is_admin / is_active）は 0 / 1 の number のまま扱う。
export type Member = {
  id: number;
  discord_id: string | null;
  name: string;
  is_admin: number;
  is_active: number;
  // 削除（論理削除）した日時。NULL なら削除されていない。
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

// Hono の型引数。ルートやミドルウェアで c.env / c.get("member") を型付きで使うために使う。
export type AppEnv = {
  Bindings: Env;
  Variables: { member: Member };
};
