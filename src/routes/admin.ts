import type { Context } from "hono";
import { Hono } from "hono";
import { requireAdmin } from "../middleware/auth";
import { daysBetween, jstToday } from "../lib/dates";
import {
  IMAGE_MAX_BYTES,
  TOO_LARGE,
  parseImageContentType,
  readBodyLimited,
  sniffImageType,
} from "../lib/equipment-image";
import { notifyReturn, parseId, sendInBackground } from "./loans";
import type { AppEnv } from "../types";

// 管理 API。すべて requireAdmin を前置する。

// condition の値は公開 API と同じ available / repair / retired に統一する。
const CONDITIONS = new Set(["available", "repair", "retired"]);

const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const INVALID = Symbol("invalid");

type EquipmentRow = {
  id: string;
  name: string;
  category: string;
  condition: string;
  note: string | null;
  created_at: string;
  updated_at: string;
};

type LoanRow = {
  id: number;
  equipment_id: string;
  member_id: number;
  borrowed_at: string;
  returned_at: string | null;
  returned_by_member_id: number | null;
};

type JsonObject = Record<string, unknown>;

// JSON のオブジェクトだけ受け付ける。それ以外（配列・文字列・不正な JSON）は null。
async function readObject(c: Context<AppEnv>): Promise<JsonObject | null> {
  const body: unknown = await c.req.json().catch(() => null);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  return body as JsonObject;
}

// 空白を除いて 1 文字以上の文字列。それ以外は null。
function requiredText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

// 任意の文字列。未指定・null・空白だけは null（DB は NULL）。文字列以外は INVALID。
function optionalText(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return INVALID;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

// 種類 → 機材 ID の接頭辞。一覧にない種類は EQ。Map を使い、Object の継承プロパティを引かないようにする。
const CATEGORY_PREFIX = new Map<string, string>([
  ["カメラ", "CAM"],
  ["レンズ", "LEN"],
  ["三脚", "TRI"],
  ["カメラバッグ", "BAG"],
  ["カメラバック", "BAG"],
  ["フィルター", "FLT"],
  ["ストロボ", "STR"],
  ["SDカード", "SD"],
]);
const DEFAULT_ID_PREFIX = "EQ";
// 自動割り当てで主キーが競合したときの試行回数（最初の 1 回を含む）。
const AUTO_ID_ATTEMPTS = 3;

// 接頭辞で始まる既存 ID の数値部分の最大値（なければ 0）。
async function maxNumberWithPrefix(db: D1Database, prefix: string): Promise<number> {
  const { results } = await db
    .prepare("SELECT id FROM equipment WHERE substr(id, 1, ?) = ?")
    .bind(prefix.length, prefix)
    .all<{ id: string }>();
  let max = 0;
  for (const row of results) {
    const digits = /^\d+/.exec(row.id.slice(prefix.length));
    if (digits) max = Math.max(max, Number(digits[0]));
  }
  return max;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && err.message.includes("UNIQUE constraint failed");
}

// 機材を 1 件作る（condition は available）。作成できなければ null。主キー競合は例外のまま投げる。
async function insertEquipment(
  db: D1Database,
  id: string,
  name: string,
  category: string,
  note: string | null,
): Promise<EquipmentRow | null> {
  return db
    .prepare(
      `INSERT INTO equipment (id, name, category, condition, note)
       VALUES (?, ?, ?, ?, ?)
       RETURNING ${EQUIPMENT_COLUMNS}`,
    )
    .bind(id, name, category, "available", note)
    .first<EquipmentRow>();
}

// 機材の応答に含める列（保管場所 location は画面と API から外した）。
const EQUIPMENT_COLUMNS = "id, name, category, condition, note, created_at, updated_at";

export const adminRoutes = new Hono<AppEnv>();

// 部員一覧（id 順）。is_admin / is_active は真偽値で返す。
adminRoutes.get("/api/admin/members", requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, discord_id, name, is_admin, is_active, created_at
     FROM members ORDER BY id ASC`,
  ).all<{
    id: number;
    discord_id: string | null;
    name: string;
    is_admin: number;
    is_active: number;
    created_at: string;
  }>();
  return c.json(
    results.map((m) => ({
      id: m.id,
      discord_id: m.discord_id,
      name: m.name,
      is_admin: m.is_admin === 1,
      is_active: m.is_active === 1,
      created_at: m.created_at,
    })),
  );
});

// 部員の有効／無効を切り替える。自分自身は無効化できない（締め出し防止）。
adminRoutes.patch("/api/admin/members/:id", requireAdmin, async (c) => {
  const me = c.get("member");
  const memberId = parseId(c.req.param("id"));
  if (memberId === null) return c.json({ error: "部員が見つかりません" }, 404);

  const body = await readObject(c);
  const isActive = body?.is_active;
  if (typeof isActive !== "boolean") {
    return c.json({ error: "is_active は真偽値で指定してください" }, 400);
  }
  if (memberId === me.id && !isActive) {
    return c.json({ error: "自分自身は無効化できません" }, 400);
  }


  const updated = await c.env.DB.prepare(
    `UPDATE members SET is_active = ?, updated_at = datetime('now') WHERE id = ?
     RETURNING id, discord_id, name, is_admin, is_active, created_at`,
  )
    .bind(isActive ? 1 : 0, memberId)
    .first<{
      id: number;
      discord_id: string | null;
      name: string;
      is_admin: number;
      is_active: number;
      created_at: string;
    }>();
  if (!updated) return c.json({ error: "部員が見つかりません" }, 404);

  return c.json({
    id: updated.id,
    discord_id: updated.discord_id,
    name: updated.name,
    is_admin: updated.is_admin === 1,
    is_active: updated.is_active === 1,
    created_at: updated.created_at,
  });
});

// 貸出中の一覧。返却超過を先頭に、その中と残りは借りた順。備考を含む（管理者だけが見られる）。
adminRoutes.get("/api/admin/loans", requireAdmin, async (c) => {
  const today = jstToday();
  const { results } = await c.env.DB.prepare(
    `SELECT l.id AS loan_id, l.equipment_id, e.name AS equipment_name,
            l.member_id, m.name AS member_name, l.borrowed_at, l.due_date, l.note
     FROM loans l
     JOIN equipment e ON e.id = l.equipment_id
     JOIN members m ON m.id = l.member_id
     WHERE l.returned_at IS NULL
     ORDER BY (l.due_date IS NOT NULL AND l.due_date < ?) DESC, l.borrowed_at ASC, l.id ASC`,
  )
    .bind(today)
    .all<{
      loan_id: number;
      equipment_id: string;
      equipment_name: string;
      member_id: number;
      member_name: string;
      borrowed_at: string;
      due_date: string | null;
      note: string | null;
    }>();

  return c.json(
    results.map((row) => {
      const daysLeft = row.due_date === null ? null : daysBetween(today, row.due_date);
      return { ...row, days_left: daysLeft, overdue: daysLeft !== null && daysLeft < 0 };
    }),
  );
});

// 管理者による代理返却。returned_by_member_id には操作した管理者を入れる。
adminRoutes.post("/api/admin/loans/:id/return", requireAdmin, async (c) => {
  const me = c.get("member");
  const loanId = parseId(c.req.param("id"));
  if (loanId === null) return c.json({ error: "貸出が見つかりません" }, 404);

  const loan = await c.env.DB.prepare("SELECT id, returned_at FROM loans WHERE id = ?")
    .bind(loanId)
    .first<{ id: number; returned_at: string | null }>();
  if (!loan) return c.json({ error: "貸出が見つかりません" }, 404);
  if (loan.returned_at !== null) return c.json({ error: "すでに返却済みです" }, 409);

  // WHERE に returned_at IS NULL を入れ、同時に返却された場合の二重更新を防ぐ。
  const returned = await c.env.DB.prepare(
    `UPDATE loans SET returned_at = datetime('now'), returned_by_member_id = ?
     WHERE id = ? AND returned_at IS NULL
     RETURNING id, equipment_id, member_id, borrowed_at, returned_at, returned_by_member_id`,
  )
    .bind(me.id, loanId)
    .first<LoanRow>();
  if (!returned) return c.json({ error: "すでに返却済みです" }, 409);

  // 通知の主語は借りていた人（loans.ts の本人返却と同じ形）。
  sendInBackground(c, notifyReturn(c, returned.id));
  return c.json(returned);
});

// 機材を追加する。condition は available で作る。
// id は任意。未指定・空文字なら種類の接頭辞と連番でサーバーが割り当てる（CAM001 など）。
adminRoutes.post("/api/admin/equipment", requireAdmin, async (c) => {
  const body = await readObject(c);
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  // 未指定・null・空白だけの id は自動割り当て。それ以外は従来どおり検証する。
  const rawId = body.id;
  const explicitId =
    rawId === undefined || rawId === null || (typeof rawId === "string" && rawId.trim() === "")
      ? null
      : rawId;
  if (explicitId !== null && (typeof explicitId !== "string" || !ID_PATTERN.test(explicitId))) {
    return c.json(
      { error: "機材 ID は半角英数字と - _ の 1〜32 文字で入力してください" },
      400,
    );
  }
  const name = requiredText(body.name);
  if (name === null) return c.json({ error: "名前を入力してください" }, 400);
  const category = requiredText(body.category);
  if (category === null) return c.json({ error: "種類を入力してください" }, 400);
  const note = optionalText(body.note);
  if (note === INVALID) return c.json({ error: "備考は文字列で指定してください" }, 400);

  if (explicitId !== null) {
    const id = explicitId as string;
    const existing = await c.env.DB.prepare("SELECT id FROM equipment WHERE id = ?")
      .bind(id)
      .first();
    if (existing) return c.json({ error: "この機材 ID はすでに登録されています" }, 409);

    try {
      const row = await insertEquipment(c.env.DB, id, name, category, note);
      if (!row) return c.json({ error: "サーバーエラーが発生しました" }, 500);
      return c.json(row, 201);
    } catch (err) {
      // 事前チェックの後に同じ ID が登録された競合。
      if (isUniqueViolation(err)) {
        return c.json({ error: "この機材 ID はすでに登録されています" }, 409);
      }
      throw err;
    }
  }

  // 自動割り当て: 接頭辞付きの既存 ID の最大番号 + 1 から始め、競合したら番号を進めて再試行する。
  const prefix = CATEGORY_PREFIX.get(category) ?? DEFAULT_ID_PREFIX;
  let next = (await maxNumberWithPrefix(c.env.DB, prefix)) + 1;
  for (let attempt = 0; attempt < AUTO_ID_ATTEMPTS; attempt++) {
    const id = `${prefix}${String(next).padStart(3, "0")}`;
    try {
      const row = await insertEquipment(c.env.DB, id, name, category, note);
      if (!row) return c.json({ error: "サーバーエラーが発生しました" }, 500);
      return c.json(row, 201);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      next += 1;
    }
  }
  return c.json(
    { error: "機材 ID を自動で割り当てられませんでした。ID を指定してもう一度お試しください" },
    409,
  );
});

// 機材の部分更新。送られた項目だけを変更する（廃棄は condition=retired で表す。削除はしない）。
adminRoutes.patch("/api/admin/equipment/:id", requireAdmin, async (c) => {
  const equipmentId = c.req.param("id");
  const body = await readObject(c);
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  // SET 句は固定の列名だけから組み立て、値はすべて bind する。
  const sets: string[] = [];
  const values: (string | null)[] = [];

  if ("name" in body) {
    const name = requiredText(body.name);
    if (name === null) return c.json({ error: "名前は空にできません" }, 400);
    sets.push("name = ?");
    values.push(name);
  }
  if ("category" in body) {
    const category = requiredText(body.category);
    if (category === null) return c.json({ error: "種類は空にできません" }, 400);
    sets.push("category = ?");
    values.push(category);
  }
  if ("condition" in body) {
    const condition = typeof body.condition === "string" ? body.condition : "";
    if (!CONDITIONS.has(condition)) {
      return c.json({ error: "状態の指定が正しくありません" }, 400);
    }
    sets.push("condition = ?");
    values.push(condition);
  }
  if ("note" in body) {
    const note = optionalText(body.note);
    if (note === INVALID) return c.json({ error: "備考は文字列で指定してください" }, 400);
    sets.push("note = ?");
    values.push(note);
  }
  if (sets.length === 0) return c.json({ error: "変更する項目を指定してください" }, 400);

  sets.push("updated_at = datetime('now')");
  const row = await c.env.DB.prepare(
    `UPDATE equipment SET ${sets.join(", ")} WHERE id = ?
     RETURNING ${EQUIPMENT_COLUMNS}`,
  )
    .bind(...values, equipmentId)
    .first<EquipmentRow>();
  if (!row) return c.json({ error: "機材が見つかりません" }, 404);

  return c.json(row);
});

// 機材画像の登録・差し替え。ボディは画像の生バイナリ（Content-Type で形式を示す）。
// 画面で縮小して送るのが前提だが、形式とサイズはここでも必ず検証する。
adminRoutes.put("/api/admin/equipment/:id/image", requireAdmin, async (c) => {
  const contentType = parseImageContentType(c.req.header("Content-Type"));
  if (contentType === null) {
    return c.json({ error: "画像は JPEG / PNG / WebP のいずれかで送ってください" }, 400);
  }

  const body = await readBodyLimited(c.req.raw, IMAGE_MAX_BYTES);
  if (body === TOO_LARGE) {
    return c.json({ error: "画像は 1MB 以下にしてください" }, 400);
  }
  const bytes = new Uint8Array(body);
  if (bytes.byteLength === 0) return c.json({ error: "画像が空です" }, 400);

  // 宣言された形式と中身が一致することを確認する（別形式の偽装や壊れたデータを入れない）。
  if (sniffImageType(bytes) !== contentType) {
    return c.json({ error: "画像の形式が Content-Type と一致しません" }, 400);
  }

  const updated = await c.env.DB.prepare(
    "UPDATE equipment SET image_data = ?, image_type = ?, updated_at = datetime('now') WHERE id = ? RETURNING id",
  )
    .bind(body, contentType, c.req.param("id"))
    .first<{ id: string }>();
  if (!updated) return c.json({ error: "機材が見つかりません" }, 404);

  return c.json({ ok: true });
});

// 機材画像の削除。画像のない機材に対しても成功として扱う（冪等）。機材がなければ 404。
adminRoutes.delete("/api/admin/equipment/:id/image", requireAdmin, async (c) => {
  const updated = await c.env.DB.prepare(
    "UPDATE equipment SET image_data = NULL, image_type = NULL, updated_at = datetime('now') WHERE id = ? RETURNING id",
  )
    .bind(c.req.param("id"))
    .first<{ id: string }>();
  if (!updated) return c.json({ error: "機材が見つかりません" }, 404);

  return c.json({ ok: true });
});
