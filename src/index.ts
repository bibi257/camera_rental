import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { adminRoutes } from "./routes/admin";
import { authRoutes } from "./routes/auth";
import { equipmentRoutes } from "./routes/equipment";
import { loanRoutes } from "./routes/loans";
import { reservationRoutes } from "./routes/reservations";
import type { AppEnv } from "./types";

const app = new Hono<AppEnv>();

// 想定外のエラーも { error: string } の JSON で返す。
app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: "サーバーエラーが発生しました" }, 500);
});

app.get("/api/health", (c) => c.json({ ok: true }));

// API ルート（登録順が重要: 下の catch-all より前に置く）。
app.route("/", authRoutes);
app.route("/", equipmentRoutes);
app.route("/", loanRoutes);
app.route("/", reservationRoutes);
app.route("/", adminRoutes);

// 未定義の API パスは JSON の 404 を返す
app.all("/api/*", (c) => c.json({ error: "Not Found" }, 404));

// それ以外は静的アセットに委譲する（見つからなければ ASSETS 側が 404 を返す）
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
