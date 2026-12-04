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
  loginFailed: "ログインに失敗しました。もう一度お試しください",
  notInGuild: "部のサーバーに参加しているアカウントでログインしてください",
  noRole: "部員ロールがありません。管理者に確認してください",
  inactive: "このアカウントは一時停止されています。管理者に確認してください",
  deleted: "このアカウントは利用できません。管理者に確認してください",
  notConfigured: "サーバー設定が未完了です",
} as const;

// OAuth に必要な環境変数。1 つでも欠けていれば「設定未完了」を返す。
const REQUIRED_OAUTH_VARS = [
  "DISCORD_CLIENT_ID",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_GUILD_ID",
  "MEMBER_ROLE_ID",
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
    if (!roles.includes(c.env.MEMBER_ROLE_ID) && !roles.includes(c.env.ADMIN_ROLE_ID)) {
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

// ローカル専用のログイン。ENABLE_DEV_LOGIN が "1" のときだけ有効（それ以外は 404）。
// 本番では ENABLE_DEV_LOGIN を設定しないこと。
authRoutes.post("/auth/dev-login", async (c) => {
  if (c.env.ENABLE_DEV_LOGIN !== "1") return c.json({ error: "Not Found" }, 404);

  const body = await c.req.json<{ member_id?: unknown }>().catch(() => null);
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
