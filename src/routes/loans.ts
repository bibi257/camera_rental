import type { Context } from "hono";
import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { buildLoanMessage, notifyDiscord } from "../lib/webhook";
import type { AppEnv } from "../types";

type LoanRow = {
  id: number;
  equipment_id: string;
  member_id: number;
  borrowed_at: string;
  returned_at: string | null;
  returned_by_member_id: number | null;
};

// 正の整数の ID だけ受け付ける。不正なら null。
export function parseId(raw: string): number | null {
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : null;
}

// 通知を応答の後で送るため waitUntil に載せる。通知の失敗は本体の結果に影響させない。
// waitUntil が使えない環境（テスト等）では例外になるが、通知の Promise は走らせたままにして本体は止めない。
export function sendInBackground(c: Context<AppEnv>, job: Promise<void>): void {
  try {
    c.executionCtx.waitUntil(job);
  } catch {
    // waitUntil が無い環境。job は既に開始されている（notifyDiscord は例外を投げない）。
  }
}

export const loanRoutes = new Hono<AppEnv>();

// 貸出: 機材を借りる。二重貸出は部分ユニークインデックスの違反として検出する。
loanRoutes.post("/api/loans", requireAuth, async (c) => {
  const me = c.get("member");
  const body = await c.req.json<{ equipment_id?: unknown }>().catch(() => null);
  const equipmentId = body?.equipment_id;
  if (typeof equipmentId !== "string" || equipmentId === "") {
    return c.json({ error: "equipment_id が必要です" }, 400);
  }

  const equipment = await c.env.DB.prepare("SELECT name, condition FROM equipment WHERE id = ?")
    .bind(equipmentId)
    .first<{ name: string; condition: string }>();
  if (!equipment) return c.json({ error: "機材が見つかりません" }, 404);
  if (equipment.condition === "repair") {
    return c.json({ error: "修理中のため借りられません" }, 409);
  }
  if (equipment.condition === "retired") {
    return c.json({ error: "この機材は貸出できません" }, 409);
  }

  try {
    // 事前チェック後に状態が変わる競合に備え、INSERT 自体にも条件を付ける。
    // 「貸出可能」かつ「貸出中でない」ときだけ行が作られ、それ以外は空が返る。
    const loan = await c.env.DB.prepare(
      `INSERT INTO loans (equipment_id, member_id)
       SELECT ?, ?
       WHERE EXISTS (SELECT 1 FROM equipment WHERE id = ? AND condition = 'available')
         AND NOT EXISTS (SELECT 1 FROM loans WHERE equipment_id = ? AND returned_at IS NULL)
       RETURNING id, equipment_id, member_id, borrowed_at, returned_at, returned_by_member_id`,
    )
      .bind(equipmentId, me.id, equipmentId, equipmentId)
      .first<LoanRow>();
    if (loan) {
      const message = buildLoanMessage(
        "borrow",
        me,
        { id: equipmentId, name: equipment.name },
      );
      sendInBackground(c, notifyDiscord(c.env, message));
      return c.json(loan, 201);
    }

    // 競合で INSERT が空振りした場合は、現在の状態から理由を特定して返す。
    const now = await c.env.DB.prepare(
      `SELECT e.condition AS condition,
              (SELECT COUNT(*) FROM loans l WHERE l.equipment_id = e.id AND l.returned_at IS NULL) AS active
       FROM equipment e WHERE e.id = ?`,
    )
      .bind(equipmentId)
      .first<{ condition: string; active: number }>();
    if (now && now.active > 0) return c.json({ error: "すでに貸出中です" }, 409);
    if (now?.condition === "repair") {
      return c.json({ error: "修理中のため借りられません" }, 409);
    }
    return c.json({ error: "この機材は貸出できません" }, 409);
  } catch (err) {
    if (err instanceof Error && err.message.includes("UNIQUE constraint failed")) {
      return c.json({ error: "すでに貸出中です" }, 409);
    }
    throw err;
  }
});

// 返却: 自分が借りている未返却の貸出だけ返却できる。
loanRoutes.post("/api/loans/:id/return", requireAuth, async (c) => {
  const me = c.get("member");
  const loanId = parseId(c.req.param("id"));
  if (loanId === null) return c.json({ error: "貸出が見つかりません" }, 404);

  const loan = await c.env.DB.prepare(
    `SELECT id, equipment_id, member_id, borrowed_at, returned_at, returned_by_member_id
     FROM loans WHERE id = ? AND returned_at IS NULL`,
  )
    .bind(loanId)
    .first<LoanRow>();
  if (!loan) return c.json({ error: "貸出が見つかりません" }, 404);
  if (loan.member_id !== me.id) return c.json({ error: "自分の貸出だけ返却できます" }, 403);

  // WHERE に returned_at IS NULL を入れて、同時に返却された場合の二重更新を防ぐ。
  const returned = await c.env.DB.prepare(
    `UPDATE loans SET returned_at = datetime('now'), returned_by_member_id = ?
     WHERE id = ? AND returned_at IS NULL
     RETURNING id, equipment_id, member_id, borrowed_at, returned_at, returned_by_member_id`,
  )
    .bind(me.id, loanId)
    .first<LoanRow>();
  if (!returned) return c.json({ error: "貸出が見つかりません" }, 404);

  // 通知の主語は「借りていた人」（返却した人ではない）。名前は通知の中でだけ引く。
  sendInBackground(c, notifyReturn(c, returned.id));
  return c.json(returned);
});

// 返却通知の文を作って送る。DB の読み取りに失敗しても通知だけが欠けるよう、例外はここで握りつぶす。
export async function notifyReturn(c: Context<AppEnv>, loanId: number): Promise<void> {
  try {
    const row = await c.env.DB.prepare(
      `SELECT m.name AS member_name, m.discord_id AS discord_id, e.id AS equipment_id, e.name AS equipment_name
       FROM loans l
       JOIN members m ON m.id = l.member_id
       JOIN equipment e ON e.id = l.equipment_id
       WHERE l.id = ?`,
    )
      .bind(loanId)
      .first<{
        member_name: string;
        discord_id: string | null;
        equipment_id: string;
        equipment_name: string;
      }>();
    if (!row) return;
    const message = buildLoanMessage(
      "return",
      { name: row.member_name, discord_id: row.discord_id },
      { id: row.equipment_id, name: row.equipment_name },
    );
    await notifyDiscord(c.env, message);
  } catch {
    console.error("Discord 返却通知の準備に失敗しました");
  }
}

// 自分の貸出中一覧（借りた順）。
loanRoutes.get("/api/loans/mine", requireAuth, async (c) => {
  const me = c.get("member");
  const { results } = await c.env.DB.prepare(
    `SELECT l.id AS loan_id, l.equipment_id, e.name AS equipment_name, e.category, l.borrowed_at
     FROM loans l
     JOIN equipment e ON e.id = l.equipment_id
     WHERE l.member_id = ? AND l.returned_at IS NULL
     ORDER BY l.borrowed_at ASC, l.id ASC`,
  )
    .bind(me.id)
    .all<{
      loan_id: number;
      equipment_id: string;
      equipment_name: string;
      category: string;
      borrowed_at: string;
    }>();
  return c.json(results);
});
