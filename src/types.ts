// Workers のバインディング・環境変数と、アプリ共通の型。

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  // セッション Cookie の署名用シークレット（本番は Secret、ローカルは .dev.vars）。
  COOKIE_SECRET: string;
  // "1" のときだけ /auth/dev-login を有効にする。ローカル専用、本番では設定しない。
  ENABLE_DEV_LOGIN?: string;
};

// members 行に対応する型。SQLite のフラグ列（is_admin / is_active）は 0 / 1 の number のまま扱う。
export type Member = {
  id: number;
  discord_id: string | null;
  name: string;
  is_admin: number;
  is_active: number;
  created_at: string;
  updated_at: string;
};

// Hono の型引数。ルートやミドルウェアで c.env / c.get("member") を型付きで使うために使う。
export type AppEnv = {
  Bindings: Env;
  Variables: { member: Member };
};
