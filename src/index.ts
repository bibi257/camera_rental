import { Hono } from "hono";

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
};

const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => c.json({ ok: true }));

// 未定義の API パスは JSON の 404 を返す
app.all("/api/*", (c) => c.json({ error: "Not Found" }, 404));

// それ以外は静的アセットに委譲する（見つからなければ ASSETS 側が 404 を返す）
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
