import { Hono } from "hono";
import type { Context } from "hono";
import { buildAuthorizeUrl, exchangeCode, fetchGuildMember } from "../lib/discord";
import { clearOAuthState, issueOAuthState, readOAuthState } from "../lib/oauth-state";
import { clearSessionCookie, setSessionCookie } from "../lib/auth-cookie";
import { requireAuth } from "../middleware/auth";
import type { AppEnv, Env } from "../types";

export const authRoutes = new Hono<AppEnv>();

// OAuth のエラー画面に出す文言（すべて日本語）。
const MSG = {
  loginFailed: "ログインに失敗しました。もう一度お試しください。",
  notInGuild: "部の Discord サーバーに参加しているアカウントでログインしてください。",
  noRole: "部員ロールがありません。管理者に確認してください。",
  inactive: "このアカウントは一時停止されています。管理者に確認してください。",
  deleted: "このアカウントは利用できません。管理者に確認してください。",
  notConfigured: "サーバー設定が未完了です",
} as const;

// OAuth に必要な環境変数。1 つでも欠けていれば「設定未完了」を返す。
// MEMBER_ROLE_ID は空でもよい（空＝部員ロールのチェックをオフ）ので含めない。
const REQUIRED_OAUTH_VARS = [
  "DISCORD_CLIENT_ID",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_GUILD_ID",
  "ADMIN_ROLE_ID",
  "COOKIE_SECRET",
] as const satisfies readonly (keyof Env)[];

function isOAuthConfigured(env: Env): boolean {
  return REQUIRED_OAUTH_VARS.every((key) => typeof env[key] === "string" && env[key] !== "");
}

// OAuth 経路のエラーは素の 500 ではなく、この簡単な HTML で返す。
function errorPage(c: Context<AppEnv>, message: string, status: 400 | 403 | 500) {
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ログインできません</title>
</head>
<body>
<h1>ログインできません</h1>
<p>${message}</p>
<p><a href="/">トップへ戻る</a></p>
</body>
</html>`;
  return c.html(html, status);
}

// 自分の情報。
authRoutes.get("/api/me", requireAuth, (c) => {
  const me = c.get("member");
  return c.json({ id: me.id, name: me.name, is_admin: me.is_admin === 1 });
});

// ログアウト: セッション Cookie を消す。
authRoutes.post("/auth/logout", (c) => {
  clearSessionCookie(c);
  return c.json({ ok: true });
});

// Discord ログイン開始: state を署名 Cookie に保存し、Discord の認可画面へ飛ばす。
authRoutes.get("/auth/login", async (c) => {
  if (!isOAuthConfigured(c.env)) return errorPage(c, MSG.notConfigured, 500);

  const state = await issueOAuthState(c);
  const redirectUri = `${new URL(c.req.url).origin}/auth/callback`;
  return c.redirect(buildAuthorizeUrl(c.env, state, redirectUri), 302);
});

// Discord からの戻り先: state 検証 → トークン交換 → サーバー所属・ロール確認 → 部員の作成/更新 → セッション発行。
authRoutes.get("/auth/callback", async (c) => {
  if (!isOAuthConfigured(c.env)) return errorPage(c, MSG.notConfigured, 500);

  // state は 1 回限り。結果によらず Cookie を消す。
  const cookieState = await readOAuthState(c);
  clearOAuthState(c);

  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state || !cookieState || state !== cookieState) {
    return errorPage(c, MSG.loginFailed, 400);
  }

  try {
    const redirectUri = `${new URL(c.req.url).origin}/auth/callback`;
    const accessToken = await exchangeCode(c.env, code, redirectUri);

    const guildMember = await fetchGuildMember(c.env, accessToken);
    if (!guildMember) return errorPage(c, MSG.notInGuild, 403);

    const roles = guildMember.roles;
    // MEMBER_ROLE_ID が空（未設定）のときは部員ロールのチェックをしない。ギルドメンバーであれば通す。
    if (c.env.MEMBER_ROLE_ID && !roles.includes(c.env.MEMBER_ROLE_ID) && !roles.includes(c.env.ADMIN_ROLE_ID)) {
      return errorPage(c, MSG.noRole, 403);
    }

    const discordId = guildMember.user.id;
    const name =
      guildMember.nick || guildMember.user.global_name || guildMember.user.username;
    const isAdmin = roles.includes(c.env.ADMIN_ROLE_ID) ? 1 : 0;

    let existing = await c.env.DB.prepare("SELECT id, is_active, deleted_at FROM members WHERE discord_id = ?")
      .bind(discordId)
      .first<{ id: number; is_active: number; deleted_at: string | null }>();

    let memberId: number;
    if (!existing) {
      try {
        const inserted = await c.env.DB.prepare(
          "INSERT INTO members (discord_id, name, is_admin) VALUES (?, ?, ?) RETURNING id",
        )
          .bind(discordId, name, isAdmin)
          .first<{ id: number }>();
        if (!inserted) return errorPage(c, MSG.loginFailed, 500);
        memberId = inserted.id;
        await setSessionCookie(c, memberId);
        return c.redirect("/", 302);
      } catch (err) {
        // 同時ログイン（二重クリック・複数タブ）で先に登録された場合は、既存として処理し直す。
        if (!(err instanceof Error && err.message.includes("UNIQUE constraint failed"))) throw err;
        existing = await c.env.DB.prepare("SELECT id, is_active, deleted_at FROM members WHERE discord_id = ?")
          .bind(discordId)
          .first<{ id: number; is_active: number; deleted_at: string | null }>();
        if (!existing) return errorPage(c, MSG.loginFailed, 500);
      }
    }

    // 削除済み・一時停止中の部員は、同じ Discord アカウントで入り直しても通さない。
    if (existing.deleted_at !== null) return errorPage(c, MSG.deleted, 403);
    if (existing.is_active !== 1) return errorPage(c, MSG.inactive, 403);
    await c.env.DB.prepare(
      "UPDATE members SET name = ?, is_admin = ?, updated_at = datetime('now') WHERE id = ?",
    )
      .bind(name, isAdmin, existing.id)
      .run();
    memberId = existing.id;

    await setSessionCookie(c, memberId);
    return c.redirect("/", 302);
  } catch (err) {
    // 秘密情報を含みうる詳細は出さず、メッセージだけ記録する。
    console.error("Discord OAuth callback failed:", err instanceof Error ? err.message : "unknown");
    return errorPage(c, MSG.loginFailed, 500);
  }
});

// 仮ログイン（ローカル・プレビュー専用）が有効か。
// ENABLE_DEV_LOGIN が "1" のときだけ有効（ホスト名では判定しない）。
// 本番には ENABLE_DEV_LOGIN を設定しないこと。理由と設定場所は README の「仮ログイン（dev-login）」。
function devLoginEnabled(c: Context<AppEnv>): boolean {
  return c.env.ENABLE_DEV_LOGIN === "1";
}

// 仮ログインの役割ごとの固定値。discord_id は実在の Discord ID と衝突しない文字列にする。
const DEV_MEMBERS = {
  admin: { discordId: "dev-admin", name: "仮管理者", isAdmin: 1 },
  member: { discordId: "dev-member", name: "仮部員", isAdmin: 0 },
} as const;
type DevRole = keyof typeof DEV_MEMBERS;

function isDevRole(value: unknown): value is DevRole {
  return value === "admin" || value === "member";
}

// その環境の DB にある仮ユーザーを使う。無ければ作る。
// 停止・削除されていた場合は有効化して使う（仮ログインを確実に通すため）。
async function findOrCreateDevMember(db: D1Database, role: DevRole): Promise<number> {
  const seed = DEV_MEMBERS[role];
  const selectByDiscordId = () =>
    db.prepare("SELECT id FROM members WHERE discord_id = ?").bind(seed.discordId).first<{ id: number }>();

  const existing = await selectByDiscordId();
  if (existing) {
    await db.prepare(
      "UPDATE members SET name = ?, is_admin = ?, is_active = 1, deleted_at = NULL, updated_at = datetime('now') WHERE id = ?",
    )
      .bind(seed.name, seed.isAdmin, existing.id)
      .run();
    return existing.id;
  }

  let inserted: { id: number } | null;
  try {
    inserted = await db.prepare(
      "INSERT INTO members (discord_id, name, is_admin) VALUES (?, ?, ?) RETURNING id",
    )
      .bind(seed.discordId, seed.name, seed.isAdmin)
      .first<{ id: number }>();
  } catch (err) {
    // 二重クリックなどで同時に作られた場合は、作成済みの行を使う。
    if (!(err instanceof Error && err.message.includes("UNIQUE constraint failed"))) throw err;
    inserted = await selectByDiscordId();
  }
  if (!inserted) throw new Error("dev member could not be created");
  return inserted.id;
}

// 仮ログインが有効かどうかだけを返す（画面の仮ログインボタンを出すかの判定用）。無効なら 404。
authRoutes.get("/auth/dev-login", (c) => {
  if (!devLoginEnabled(c)) return c.json({ error: "Not Found" }, 404);
  return c.json({ enabled: true });
});

// 仮ログイン。
// - { role: "admin" | "member" }: その環境の DB 内の仮ユーザーを find-or-create してログインする。
// - { member_id: number }: 既存の指定部員としてログインする（従来どおり）。
// 無効な環境では常に 404。
authRoutes.post("/auth/dev-login", async (c) => {
  if (!devLoginEnabled(c)) return c.json({ error: "Not Found" }, 404);
  // COOKIE_SECRET が未設定だと、仮ユーザーを DB に書いた後でセッションの発行に失敗する。DB に触る前に止める。
  // プレビューは本番の Secret を引き継がないので、設定し忘れやすい（README の「仮ログイン（dev-login）」）。
  if (!c.env.COOKIE_SECRET) {
    return c.json({ error: "COOKIE_SECRET が未設定です。この環境の Secret に設定してください。" }, 500);
  }

  const body = await c.req.json<{ member_id?: unknown; role?: unknown }>().catch(() => null);

  if (body?.role !== undefined) {
    if (!isDevRole(body.role)) return c.json({ error: "role が不正です" }, 400);
    const memberId = await findOrCreateDevMember(c.env.DB, body.role);
    await setSessionCookie(c, memberId);
    return c.json({ ok: true });
  }

  const memberId = body?.member_id;
  if (typeof memberId !== "number" || !Number.isInteger(memberId)) {
    return c.json({ error: "member_id が不正です" }, 400);
  }

  const member = await c.env.DB.prepare("SELECT id FROM members WHERE id = ? AND is_active = 1 AND deleted_at IS NULL")
    .bind(memberId)
    .first<{ id: number }>();
  if (!member) return c.json({ error: "部員が見つかりません" }, 404);

  await setSessionCookie(c, member.id);
  return c.json({ ok: true });
});
