import { Hono } from "hono";
import { clearSessionCookie, setSessionCookie } from "../lib/auth-cookie";
import { requireAuth } from "../middleware/auth";
import type { AppEnv } from "../types";

export const authRoutes = new Hono<AppEnv>();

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

// ローカル専用のログイン。ENABLE_DEV_LOGIN が "1" のときだけ有効（それ以外は 404）。
// 本番では ENABLE_DEV_LOGIN を設定しないこと。
// Discord OAuth は次段階で、このファイルに追加する想定。
authRoutes.post("/auth/dev-login", async (c) => {
  if (c.env.ENABLE_DEV_LOGIN !== "1") return c.json({ error: "Not Found" }, 404);

  const body = await c.req.json<{ member_id?: unknown }>().catch(() => null);
  const memberId = body?.member_id;
  if (typeof memberId !== "number" || !Number.isInteger(memberId)) {
    return c.json({ error: "member_id が不正です" }, 400);
  }

  const member = await c.env.DB.prepare("SELECT id FROM members WHERE id = ? AND is_active = 1")
    .bind(memberId)
    .first<{ id: number }>();
  if (!member) return c.json({ error: "部員が見つかりません" }, 404);

  await setSessionCookie(c, member.id);
  return c.json({ ok: true });
});
