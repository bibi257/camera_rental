import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { readSessionToken, sessionSecret, verifySession } from "../lib/auth-cookie";
import type { AppEnv, Member } from "../types";

type AuthResult = { member: Member } | { status: 401 | 403; error: string };

// Cookie の検証 → members の取得 → 有効フラグの確認までをまとめて行う。
async function authenticate(c: Context<AppEnv>): Promise<AuthResult> {
  const token = readSessionToken(c);
  const session = token ? await verifySession(token, sessionSecret(c.env)) : null;
  if (!session) return { status: 401, error: "ログインが必要です。" };

  const member = await c.env.DB.prepare(
    "SELECT id, discord_id, name, is_admin, is_active, deleted_at, created_at, updated_at FROM members WHERE id = ?",
  )
    .bind(session.memberId)
    .first<Member>();
  if (!member) return { status: 401, error: "ログインが必要です。" };
  if (member.deleted_at !== null) return { status: 403, error: "このアカウントは利用できません。" };
  if (member.is_active !== 1) return { status: 403, error: "このアカウントは一時停止されています。" };

  return { member };
}

// ログイン済みの有効な部員だけ通す。通過時は c.get("member") で取り出せる。
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const result = await authenticate(c);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  c.set("member", result.member);
  await next();
});

// requireAuth に加えて管理者（is_admin = 1）だけ通す。管理 API は次段階で使う土台。
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const result = await authenticate(c);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  if (result.member.is_admin !== 1) return c.json({ error: "管理者権限が必要です" }, 403);
  c.set("member", result.member);
  await next();
});
