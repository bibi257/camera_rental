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
import { REFERENCE_URL_ERROR, REFERENCE_URL_INVALID, parseReferenceUrl } from "../lib/reference-url";
import { FALLBACK_CATEGORY, ensureCategory, ensureCategoryStatement, listCategories } from "../lib/categories";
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
  reference_url: string | null;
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
  referenceUrl: string | null,
): Promise<EquipmentRow | null> {
  const row = await db
    .prepare(
      `INSERT INTO equipment (id, name, category, condition, note, reference_url)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING ${EQUIPMENT_COLUMNS}`,
    )
    .bind(id, name, category, "available", note, referenceUrl)
    .first<EquipmentRow>();
  // 新しい種類名なら、種類の台帳の末尾に加える。
  if (row) await ensureCategory(db, category);
  return row;
}

// 機材の応答に含める列（保管場所 location は画面と API から外した）。
const EQUIPMENT_COLUMNS = "id, name, category, condition, note, reference_url, created_at, updated_at";

export const adminRoutes = new Hono<AppEnv>();

// ---- 部員管理 ----
// 削除済み（deleted_at あり）の部員は一覧にも操作の対象にも出さない（履歴のために行だけ残す）。

// Discord のユーザー ID（数字 17〜20 桁）。
const DISCORD_ID_PATTERN = /^\d{17,20}$/;

type MemberRow = {
  id: number;
  discord_id: string | null;
  name: string;
  is_admin: number;
  is_active: number;
  created_at: string;
  active_loans: number;
};

type BanRow = {
  id: number;
  member_id: number;
  equipment_id: string | null;
  equipment_name: string | null;
  category: string | null;
};

const MEMBER_SELECT = `SELECT m.id, m.discord_id, m.name, m.is_admin, m.is_active, m.created_at,
         (SELECT COUNT(*) FROM loans l WHERE l.member_id = m.id AND l.returned_at IS NULL) AS active_loans
  FROM members m`;

const BAN_SELECT = `SELECT b.id, b.member_id, b.equipment_id, e.name AS equipment_name, b.category
  FROM member_bans b LEFT JOIN equipment e ON e.id = b.equipment_id`;

function banJson(b: BanRow) {
  return b.equipment_id !== null
    ? { id: b.id, type: "equipment", equipment_id: b.equipment_id, equipment_name: b.equipment_name }
    : { id: b.id, type: "category", category: b.category };
}

function memberJson(m: MemberRow, bans: BanRow[]) {
  return {
    id: m.id,
    discord_id: m.discord_id,
    name: m.name,
    is_admin: m.is_admin === 1,
    is_active: m.is_active === 1,
    created_at: m.created_at,
    active_loans: m.active_loans,
    // 種類 → 機材の順、それぞれ名前順。
    bans: bans.map(banJson),
  };
}

const BAN_ORDER = "ORDER BY (b.category IS NULL), b.category, e.name, b.equipment_id";

// 削除されていない部員 1 人を禁止の一覧つきで返す。いなければ null。
async function loadMember(db: D1Database, memberId: number) {
  const member = await db
    .prepare(`${MEMBER_SELECT} WHERE m.id = ? AND m.deleted_at IS NULL`)
    .bind(memberId)
    .first<MemberRow>();
  if (!member) return null;
  const { results } = await db
    .prepare(`${BAN_SELECT} WHERE b.member_id = ? ${BAN_ORDER}`)
    .bind(memberId)
    .all<BanRow>();
  return memberJson(member, results);
}

// 部員一覧（id 順、削除済みを除く）。貸出中の件数と貸出禁止の一覧を含む。
adminRoutes.get("/api/admin/members", requireAdmin, async (c) => {
  const [members, bans] = await c.env.DB.batch<MemberRow | BanRow>([
    c.env.DB.prepare(`${MEMBER_SELECT} WHERE m.deleted_at IS NULL ORDER BY m.id ASC`),
    c.env.DB.prepare(
      `${BAN_SELECT} JOIN members m ON m.id = b.member_id WHERE m.deleted_at IS NULL ${BAN_ORDER}`,
    ),
  ]);
  const byMember = new Map<number, BanRow[]>();
  for (const ban of bans.results as BanRow[]) {
    const list = byMember.get(ban.member_id) ?? [];
    list.push(ban);
    byMember.set(ban.member_id, list);
  }
  return c.json(
    (members.results as MemberRow[]).map((m) => memberJson(m, byMember.get(m.id) ?? [])),
  );
});

// 部員を先に登録する（Discord ID と名前）。本人が Discord でログインすると、この行に紐づく。
// ログインには今までどおり部員ロールが必要。名前はログインのたびに Discord の表示名で上書きされる。
// 削除済みの部員と同じ Discord ID なら、その部員を元に戻す（履歴をつなげるため）。
adminRoutes.post("/api/admin/members", requireAdmin, async (c) => {
  const body = await readObject(c);
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  const discordId = typeof body.discord_id === "string" ? body.discord_id.trim() : "";
  if (!DISCORD_ID_PATTERN.test(discordId)) {
    return c.json({ error: "Discord ID は数字 17〜20 桁で入力してください。" }, 400);
  }
  const name = requiredText(body.name);
  if (name === null) return c.json({ error: "名前を入力してください。" }, 400);

  const existing = await c.env.DB.prepare("SELECT id, name, deleted_at FROM members WHERE discord_id = ?")
    .bind(discordId)
    .first<{ id: number; name: string; deleted_at: string | null }>();
  if (existing && existing.deleted_at === null) {
    return c.json({ error: `この Discord ID は ${existing.name} さんとして登録済みです` }, 409);
  }

  if (existing) {
    await c.env.DB.prepare(
      `UPDATE members SET name = ?, is_active = 1, deleted_at = NULL, updated_at = datetime('now')
       WHERE id = ?`,
    )
      .bind(name, existing.id)
      .run();
    const restored = await loadMember(c.env.DB, existing.id);
    return c.json({ ...restored, restored: true }, 200);
  }

  try {
    const inserted = await c.env.DB.prepare(
      "INSERT INTO members (discord_id, name) VALUES (?, ?) RETURNING id",
    )
      .bind(discordId, name)
      .first<{ id: number }>();
    if (!inserted) return c.json({ error: "サーバーエラーが発生しました" }, 500);
    return c.json(await loadMember(c.env.DB, inserted.id), 201);
  } catch (err) {
    // 確認の後に同じ ID でログイン・登録された競合。
    if (isUniqueViolation(err)) return c.json({ error: "この Discord ID はすでに登録されています" }, 409);
    throw err;
  }
});

// 部員の部分更新: 名前（name）と、一時停止／再開（is_active）。
// 自分自身は一時停止できない（締め出し防止）。
adminRoutes.patch("/api/admin/members/:id", requireAdmin, async (c) => {
  const me = c.get("member");
  const memberId = parseId(c.req.param("id"));
  if (memberId === null) return c.json({ error: "部員が見つかりません" }, 404);

  const body = await readObject(c);
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  const sets: string[] = [];
  const values: (string | number)[] = [];
  if ("name" in body) {
    const name = requiredText(body.name);
    if (name === null) return c.json({ error: "名前は空にできません" }, 400);
    sets.push("name = ?");
    values.push(name);
  }
  if ("is_active" in body) {
    if (typeof body.is_active !== "boolean") {
      return c.json({ error: "is_active は真偽値で指定してください" }, 400);
    }
    if (memberId === me.id && !body.is_active) {
      return c.json({ error: "自分自身は一時停止できません" }, 400);
    }
    sets.push("is_active = ?");
    values.push(body.is_active ? 1 : 0);
  }
  if (sets.length === 0) return c.json({ error: "変更する項目を指定してください" }, 400);

  sets.push("updated_at = datetime('now')");
  const updated = await c.env.DB.prepare(
    `UPDATE members SET ${sets.join(", ")} WHERE id = ? AND deleted_at IS NULL RETURNING id`,
  )
    .bind(...values, memberId)
    .first<{ id: number }>();
  if (!updated) return c.json({ error: "部員が見つかりません" }, 404);

  return c.json(await loadMember(c.env.DB, memberId));
});

// 部員の削除（論理削除）。一覧から消え、ログインもできなくなる。貸出・予約の履歴は残す。
// 貸出中の機材がある部員は削除できない（先に返却する）。有効な予約は取り消す。
adminRoutes.delete("/api/admin/members/:id", requireAdmin, async (c) => {
  const me = c.get("member");
  const memberId = parseId(c.req.param("id"));
  if (memberId === null) return c.json({ error: "部員が見つかりません" }, 404);
  if (memberId === me.id) return c.json({ error: "自分自身は削除できません" }, 400);

  const member = await loadMember(c.env.DB, memberId);
  if (!member) return c.json({ error: "部員が見つかりません" }, 404);
  if (member.active_loans > 0) {
    return c.json({ error: "貸出中の機材があるため削除できません。先に返却してください。" }, 409);
  }

  // 予約の取り消しと削除を 1 トランザクションで行う。貸出が同時に作られていたら削除しない。
  const [cancelled, deleted] = await c.env.DB.batch<{ id: number }>([
    c.env.DB.prepare(
      `UPDATE reservations
       SET status = 'cancelled', cancelled_at = datetime('now'), cancelled_by_member_id = ?
       WHERE member_id = ? AND status = 'active'
         AND NOT EXISTS (SELECT 1 FROM loans WHERE member_id = ? AND returned_at IS NULL)
       RETURNING id`,
    ).bind(me.id, memberId, memberId),
    c.env.DB.prepare(
      `UPDATE members SET deleted_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM loans WHERE member_id = ? AND returned_at IS NULL)
       RETURNING id`,
    ).bind(memberId, memberId),
  ]);
  if (deleted.results.length === 0) {
    return c.json({ error: "貸出中の機材があるため削除できません。先に返却してください。" }, 409);
  }
  return c.json({ ok: true, cancelled_reservations: cancelled.results.length });
});

// 貸出禁止を追加する。{ equipment_id } で機材 1 点、{ category } で種類ごと。
adminRoutes.post("/api/admin/members/:id/bans", requireAdmin, async (c) => {
  const memberId = parseId(c.req.param("id"));
  if (memberId === null) return c.json({ error: "部員が見つかりません" }, 404);
  const body = await readObject(c);
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  const member = await c.env.DB.prepare("SELECT id FROM members WHERE id = ? AND deleted_at IS NULL")
    .bind(memberId)
    .first();
  if (!member) return c.json({ error: "部員が見つかりません" }, 404);

  const equipmentId = requiredText(body.equipment_id);
  const category = requiredText(body.category);
  if ((equipmentId === null) === (category === null)) {
    return c.json({ error: "借りられないようにする種類か機材を 1 つ選んでください" }, 400);
  }

  if (equipmentId !== null) {
    const exists = await c.env.DB.prepare("SELECT id FROM equipment WHERE id = ?").bind(equipmentId).first();
    if (!exists) return c.json({ error: "機材が見つかりません" }, 404);
  } else {
    const exists = await c.env.DB.prepare("SELECT 1 FROM equipment WHERE category = ? LIMIT 1")
      .bind(category)
      .first();
    if (!exists) return c.json({ error: "その種類の機材がありません" }, 404);
  }

  try {
    const row = await c.env.DB.prepare(
      "INSERT INTO member_bans (member_id, equipment_id, category) VALUES (?, ?, ?) RETURNING id",
    )
      .bind(memberId, equipmentId, category)
      .first<{ id: number }>();
    if (!row) return c.json({ error: "サーバーエラーが発生しました" }, 500);
  } catch (err) {
    if (isUniqueViolation(err)) return c.json({ error: "すでに貸出不可に設定されています" }, 409);
    throw err;
  }
  return c.json(await loadMember(c.env.DB, memberId), 201);
});

// 貸出禁止を解除する。
adminRoutes.delete("/api/admin/members/:id/bans/:banId", requireAdmin, async (c) => {
  const memberId = parseId(c.req.param("id"));
  const banId = parseId(c.req.param("banId"));
  if (memberId === null || banId === null) return c.json({ error: "貸出制限の設定が見つかりません" }, 404);

  const removed = await c.env.DB.prepare(
    "DELETE FROM member_bans WHERE id = ? AND member_id = ? RETURNING id",
  )
    .bind(banId, memberId)
    .first();
  if (!removed) return c.json({ error: "貸出制限の設定が見つかりません" }, 404);

  const member = await loadMember(c.env.DB, memberId);
  if (!member) return c.json({ error: "部員が見つかりません" }, 404);
  return c.json(member);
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
      { error: "機材 ID は半角英数字と - _ の 1〜32 文字で入力してください。" },
      400,
    );
  }
  const name = requiredText(body.name);
  if (name === null) return c.json({ error: "名前を入力してください。" }, 400);
  const category = requiredText(body.category);
  if (category === null) return c.json({ error: "種類を入力してください。" }, 400);
  const note = optionalText(body.note);
  if (note === INVALID) return c.json({ error: "備考は文字列で指定してください" }, 400);
  const referenceUrl = parseReferenceUrl(body.reference_url);
  if (referenceUrl === REFERENCE_URL_INVALID) return c.json({ error: REFERENCE_URL_ERROR }, 400);

  if (explicitId !== null) {
    const id = explicitId as string;
    const existing = await c.env.DB.prepare("SELECT id FROM equipment WHERE id = ?")
      .bind(id)
      .first();
    if (existing) return c.json({ error: "この機材 ID はすでに登録されています" }, 409);

    try {
      const row = await insertEquipment(c.env.DB, id, name, category, note, referenceUrl);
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
      const row = await insertEquipment(c.env.DB, id, name, category, note, referenceUrl);
      if (!row) return c.json({ error: "サーバーエラーが発生しました" }, 500);
      return c.json(row, 201);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      next += 1;
    }
  }
  return c.json(
    { error: "機材 ID を自動で割り当てられませんでした。ID を指定してもう一度お試しください。" },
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
  if ("reference_url" in body) {
    const referenceUrl = parseReferenceUrl(body.reference_url);
    if (referenceUrl === REFERENCE_URL_INVALID) return c.json({ error: REFERENCE_URL_ERROR }, 400);
    sets.push("reference_url = ?");
    values.push(referenceUrl);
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
  if ("category" in body) await ensureCategory(c.env.DB, row.category);

  return c.json(row);
});

// 機材画像の登録・差し替え。ボディは画像の生バイナリ（Content-Type で形式を示す）。
// 画面で縮小して送るのが前提だが、形式とサイズはここでも必ず検証する。
adminRoutes.put("/api/admin/equipment/:id/image", requireAdmin, async (c) => {
  const contentType = parseImageContentType(c.req.header("Content-Type"));
  if (contentType === null) {
    return c.json({ error: "画像は JPEG・PNG・WebP のいずれかを選んでください" }, 400);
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

// ---- 種類の管理 ----

// 種類の削除。その種類の機材はすべて「その他」に移し、種類単位の貸出禁止も外す。
// 台帳からの削除と合わせて 1 つの batch（原子的）で行う。「その他」は削除できない。
adminRoutes.delete("/api/admin/categories/:name", requireAdmin, async (c) => {
  const name = c.req.param("name");
  if (name === FALLBACK_CATEGORY) {
    return c.json({ error: "「その他」は削除できません。" }, 400);
  }

  const exists = await c.env.DB.prepare(
    `SELECT 1 FROM categories WHERE name = ?
     UNION ALL SELECT 1 FROM equipment WHERE category = ?
     LIMIT 1`,
  )
    .bind(name, name)
    .first();
  if (!exists) return c.json({ error: "種類が見つかりません" }, 404);

  const [, moved, bans] = await c.env.DB.batch([
    // 移し先の「その他」が台帳になければ先に加える（念のため）。
    ensureCategoryStatement(c.env.DB, FALLBACK_CATEGORY),
    c.env.DB.prepare(
      "UPDATE equipment SET category = ?, updated_at = datetime('now') WHERE category = ?",
    ).bind(FALLBACK_CATEGORY, name),
    c.env.DB.prepare("DELETE FROM member_bans WHERE category = ?").bind(name),
    c.env.DB.prepare("DELETE FROM categories WHERE name = ?").bind(name),
  ]);

  return c.json({
    ok: true,
    moved_equipment: moved.meta.changes,
    removed_bans: bans.meta.changes,
    categories: await listCategories(c.env.DB),
  });
});

// 種類の並び順の保存。names には今の種類をすべて、新しい順で入れる（過不足があれば 400）。
adminRoutes.put("/api/admin/categories/order", requireAdmin, async (c) => {
  const body = await readObject(c);
  if (!body || !Array.isArray(body.names) || !body.names.every((n) => typeof n === "string")) {
    return c.json({ error: "並び順の指定が正しくありません" }, 400);
  }
  const names = body.names as string[];

  // 画面に出している種類（台帳＋台帳にない機材の種類）と過不足なく一致することを確認する。
  const current = await listCategories(c.env.DB);
  const currentSet = new Set(current);
  const requestedSet = new Set(names);
  if (
    requestedSet.size !== names.length ||
    names.length !== currentSet.size ||
    !names.every((n) => currentSet.has(n))
  ) {
    return c.json({ error: "種類の一覧が変わっています。画面を読み直してからもう一度お試しください。" }, 400);
  }

  if (names.length > 0) {
    // 台帳にない種類（機材だけにあるもの）も、ここで台帳に入る。
    await c.env.DB.batch(
      names.map((name, index) =>
        c.env.DB.prepare(
          `INSERT INTO categories (name, sort_order) VALUES (?, ?)
           ON CONFLICT(name) DO UPDATE SET sort_order = excluded.sort_order`,
        ).bind(name, index + 1),
      ),
    );
  }
  return c.json({ ok: true, categories: await listCategories(c.env.DB) });
});
