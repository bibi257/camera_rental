import type { Context } from "hono";
import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { addDays, daysBetween, formatDueLabel, isValidDate, jstToday } from "../lib/dates";
import { BANNED_MESSAGE, isBanned } from "../lib/bans";
import { purgeReturnedTemporary } from "../lib/temporary-equipment";
import { buildBorrowMessage, buildReturnMessage, notifyDiscord } from "../lib/webhook";
import type { DiscordMessage } from "../lib/webhook";
import type { AppEnv, Env, Member } from "../types";

type LoanRow = {
  id: number;
  equipment_id: string;
  member_id: number;
  borrowed_at: string;
  returned_at: string | null;
  returned_by_member_id: number | null;
};

// 返却予定日と備考を含む貸出の行（貸出 API・PATCH・一覧の応答に使う）。
type LoanFullRow = LoanRow & { due_date: string | null; note: string | null };
export const LOAN_COLUMNS =
  "id, equipment_id, member_id, borrowed_at, returned_at, returned_by_member_id, due_date, note";

// 一度に借りられる点数、返却日の上限（今日から何日先まで）、備考の最大字数。
const MAX_BORROW_ITEMS = 10;
const MAX_DUE_DAYS_AHEAD = 30;
const MAX_NOTE_LENGTH = 200;

// トリガー（T1〜T4・T10）と一意制約の違反は、この理由コードを含むエラーメッセージで届く。
// 外部キー違反は存在しない機材 ID を送ったときに起きる。
const LOAN_REJECTION =
  /EQUIPMENT_UNAVAILABLE|RESERVATION_CONFLICT|RESERVATION_INVALID|MEMBER_BANNED|UNIQUE constraint failed|FOREIGN KEY constraint failed/;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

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

export function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// 備考: 未指定・null・空白だけは NULL。文字列なら前後の空白を除いて 200 字以内。
export function parseNote(value: unknown): Parsed<string | null> {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "備考は文字列で指定してください" };
  const trimmed = value.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (Array.from(trimmed).length > MAX_NOTE_LENGTH) {
    return { ok: false, error: `備考は ${MAX_NOTE_LENGTH} 字以内で入力してください` };
  }
  return { ok: true, value: trimmed };
}

// 返却予定日: 今日以上・今日から 30 日以内の実在する日付。
function parseDueDate(value: unknown, today: string): Parsed<string> {
  if (value === undefined || value === null) return { ok: false, error: "返却日を指定してください" };
  if (!isValidDate(value)) {
    return { ok: false, error: "返却日は YYYY-MM-DD 形式の実在する日付で指定してください" };
  }
  if (value < today) return { ok: false, error: "返却日は今日以降で選んでください。" };
  if (value > addDays(today, MAX_DUE_DAYS_AHEAD)) {
    return { ok: false, error: `返却日は今日から ${MAX_DUE_DAYS_AHEAD} 日以内にしてください` };
  }
  return { ok: true, value };
}

export type LoanFailure = {
  equipment_id: string;
  reason: "not_found" | "banned" | "unavailable" | "lent" | "reserved" | "changed";
  message: string;
  // reason が reserved のときだけ付く。この日までなら借りられる（無ければ null）。
  latest_due_date?: string | null;
};

// 今日以降に、指定期間 [today, dueDate] と重なる有効な予約のうち最も早い開始日。無ければ null。
// T2（貸出）・T4（延長）と同じ条件。dueDate が null（返却日未設定）は終わり無しとして扱う。
async function firstConflictingReservationStart(
  db: D1Database,
  equipmentId: string,
  dueDate: string | null,
  today: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT MIN(start_date) AS start_date FROM reservations
       WHERE equipment_id = ? AND status = 'active'
         AND start_date <= ? AND ? <= end_date`,
    )
    .bind(equipmentId, dueDate ?? "9999-12-31", today)
    .first<{ start_date: string | null }>();
  return row?.start_date ?? null;
}

// 予約と重なるときの案内。重なる最初の予約の前日を最終返却日として示す。
function reservedDetail(start: string, today: string): { message: string; latest_due_date: string | null } {
  const latest = addDays(start, -1);
  if (latest < today) {
    return { message: "予約の受け取り待ちがあるため、今日からは借りられません", latest_due_date: null };
  }
  return {
    message: `${formatDueLabel(start)} から予約があります。返却日を ${formatDueLabel(latest)} までにしてください`,
    latest_due_date: latest,
  };
}

// バッチが失敗した後に、機材ごとの理由を特定する（設計書 §4.1 の failures）。
// 判定の順序は 存在 → 禁止 → 貸出可能か → 貸出中か → 予約との重なり。
async function diagnoseLoan(
  db: D1Database,
  memberId: number,
  equipmentId: string,
  dueDate: string | null,
  today: string,
): Promise<LoanFailure | null> {
  const equipment = await db
    .prepare(
      `SELECT e.condition AS condition,
              (SELECT COUNT(*) FROM loans l WHERE l.equipment_id = e.id AND l.returned_at IS NULL) AS active_loans
       FROM equipment e WHERE e.id = ?`,
    )
    .bind(equipmentId)
    .first<{ condition: string; active_loans: number }>();

  if (!equipment) return { equipment_id: equipmentId, reason: "not_found", message: "機材が見つかりません" };
  if (await isBanned(db, memberId, equipmentId)) {
    return { equipment_id: equipmentId, reason: "banned", message: BANNED_MESSAGE };
  }
  if (equipment.condition === "retired") {
    return { equipment_id: equipmentId, reason: "unavailable", message: "この機材は貸し出しできません" };
  }
  if (equipment.condition === "repair") {
    return { equipment_id: equipmentId, reason: "unavailable", message: "修理中のため借りられません" };
  }
  if (equipment.active_loans > 0) {
    return { equipment_id: equipmentId, reason: "lent", message: "すでに貸出中です" };
  }

  const start = await firstConflictingReservationStart(db, equipmentId, dueDate, today);
  if (start !== null) {
    return { equipment_id: equipmentId, reason: "reserved", ...reservedDetail(start, today) };
  }
  return null;
}

type LoanInput = { equipmentId: string; dueDate: string | null; note: string | null };
type InsertResult = { ok: true; loans: LoanFullRow[] } | { ok: false; failures: LoanFailure[] };

// 貸出の作成。機材ごとに素の INSERT を作り、DB.batch（1 トランザクション）で流す。
// 1 件でもトリガー（T1・T2）や一意制約で失敗すれば、全件が取り消される（全部成功か全部失敗）。
async function insertLoans(
  db: D1Database,
  memberId: number,
  inputs: LoanInput[],
  today: string,
): Promise<InsertResult> {
  try {
    const results = await db.batch<LoanFullRow>(
      inputs.map((input) =>
        db
          .prepare(
            `INSERT INTO loans (equipment_id, member_id, due_date, note)
             VALUES (?, ?, ?, ?) RETURNING ${LOAN_COLUMNS}`,
          )
          .bind(input.equipmentId, memberId, input.dueDate, input.note),
      ),
    );
    return { ok: true, loans: results.map((result) => result.results[0]) };
  } catch (err) {
    if (!(err instanceof Error && LOAN_REJECTION.test(err.message))) throw err;
  }

  // 失敗の理由を機材ごとに特定する。何も残っていないことは batch の全件ロールバックで保証される。
  const failures: LoanFailure[] = [];
  for (const input of inputs) {
    const failure = await diagnoseLoan(db, memberId, input.equipmentId, input.dueDate, today);
    if (failure) failures.push(failure);
  }
  if (failures.length === 0) {
    // 診断の時点では理由が見つからない（ほかの操作と競合した）。
    return {
      ok: false,
      failures: inputs.map((input) => ({
        equipment_id: input.equipmentId,
        reason: "changed",
        message: "ほかの操作と重なったため借りられませんでした。もう一度お試しください。",
      })),
    };
  }
  return { ok: false, failures };
}

// 貸出の通知を 1 通にまとめて送る。備考がある機材は「備考: …」を付ける。失敗しても貸出の結果は変えない。
async function notifyBorrowed(env: Env, member: Member, loanIds: number[]): Promise<void> {
  try {
    const placeholders = loanIds.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT e.id AS equipment_id, e.name AS equipment_name, l.due_date, l.note
       FROM loans l
       JOIN equipment e ON e.id = l.equipment_id
       WHERE l.id IN (${placeholders})
       ORDER BY l.id ASC`,
    )
      .bind(...loanIds)
      .all<{ equipment_id: string; equipment_name: string; due_date: string | null; note: string | null }>();
    const message = buildBorrowMessage(
      member,
      results.map((row) => ({
        id: row.equipment_id,
        name: row.equipment_name,
        due_date: row.due_date,
        note: row.note,
      })),
    );
    await notifyDiscord(env, message);
  } catch {
    console.error("Discord 貸出通知の準備に失敗しました");
  }
}

export const loanRoutes = new Hono<AppEnv>();

// 貸出: 機材を借りる。
// 旧形式 { equipment_id } は従来どおり loan 単体を返す（返却日・備考は未設定）。
// 新形式 { equipment_ids, due_date, note?, items? } は複数点を 1 回で借り、{ loans: [...] } を返す。
loanRoutes.post("/api/loans", requireAuth, async (c) => {
  const me = c.get("member");
  const body = asObject(await c.req.json().catch(() => null));
  const today = jstToday();

  if (body && "equipment_ids" in body) {
    const parsed = parseBorrowRequest(body, today);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);

    const result = await insertLoans(c.env.DB, me.id, parsed.value, today);
    if (!result.ok) {
      return c.json(
        { error: "借りられない機材があるため、借りられませんでした。", failures: result.failures },
        409,
      );
    }
    sendInBackground(c, notifyBorrowed(c.env, me, result.loans.map((loan) => loan.id)));
    return c.json({ loans: result.loans }, 201);
  }

  const equipmentId = body?.equipment_id;
  if (typeof equipmentId !== "string" || equipmentId === "") {
    return c.json({ error: "equipment_id が必要です" }, 400);
  }
  const result = await insertLoans(c.env.DB, me.id, [{ equipmentId, dueDate: null, note: null }], today);
  if (!result.ok) {
    const failure = result.failures[0];
    if (failure.reason === "not_found") return c.json({ error: failure.message }, 404);
    if (failure.reason === "banned") return c.json({ error: failure.message }, 403);
    return c.json({ error: failure.message }, 409);
  }
  sendInBackground(c, notifyBorrowed(c.env, me, [result.loans[0].id]));
  return c.json(result.loans[0], 201);
});

// 新形式の貸出リクエストを検証する。items は機材ごとの上書き（API だけの機能。画面は共通入力）。
function parseBorrowRequest(body: Record<string, unknown>, today: string): Parsed<LoanInput[]> {
  const ids: unknown = body.equipment_ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    return { ok: false, error: "機材を 1 点以上選んでください" };
  }
  if (ids.length > MAX_BORROW_ITEMS) {
    return { ok: false, error: `一度に借りられるのは ${MAX_BORROW_ITEMS} 点までです` };
  }
  if (!ids.every((id): id is string => typeof id === "string" && id !== "")) {
    return { ok: false, error: "equipment_ids は機材 ID の文字列の配列で指定してください" };
  }
  if (new Set(ids).size !== ids.length) {
    return { ok: false, error: "同じ機材を複数回選ぶことはできません" };
  }

  const dueDate = parseDueDate(body.due_date, today);
  if (!dueDate.ok) return dueDate;
  const note = parseNote(body.note);
  if (!note.ok) return note;

  const overrides = new Map<string, { dueDate?: string; note?: string | null }>();
  if (body.items !== undefined) {
    if (!Array.isArray(body.items)) return { ok: false, error: "items は配列で指定してください" };
    for (const raw of body.items) {
      const entry = asObject(raw);
      const equipmentId = entry?.equipment_id;
      if (!entry || typeof equipmentId !== "string") {
        return { ok: false, error: "items の形式が正しくありません" };
      }
      if (!ids.includes(equipmentId)) {
        return { ok: false, error: "items の機材は equipment_ids に含めてください" };
      }
      if (overrides.has(equipmentId)) {
        return { ok: false, error: "items に同じ機材が重複しています" };
      }
      const override: { dueDate?: string; note?: string | null } = {};
      if ("due_date" in entry) {
        const itemDue = parseDueDate(entry.due_date, today);
        if (!itemDue.ok) return itemDue;
        override.dueDate = itemDue.value;
      }
      if ("note" in entry) {
        const itemNote = parseNote(entry.note);
        if (!itemNote.ok) return itemNote;
        override.note = itemNote.value;
      }
      overrides.set(equipmentId, override);
    }
  }

  return {
    ok: true,
    value: (ids as string[]).map((equipmentId) => {
      const override = overrides.get(equipmentId);
      return {
        equipmentId,
        dueDate: override?.dueDate ?? dueDate.value,
        note: override?.note !== undefined ? override.note : note.value,
      };
    }),
  };
}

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

  // 通知は機材を消す前に文を作る（機材名・ID を読むため）。送るのは応答の後。
  const notice = await buildReturnNotice(c.env.DB, returned.id);
  sendInBackground(c, sendReturnNotice(c.env, notice));
  // 一時的な機材なら、返却で自動的に消す（有効な予約が残るなら消さない）。失敗しても返却は成功。
  await purgeReturnedTemporary(c.env.DB, returned.equipment_id, jstToday());
  return c.json(returned);
});

// 返却通知の文を作る（主語は借りていた人）。DB の読み取りに失敗しても通知だけが欠けるよう null を返す。
export async function buildReturnNotice(db: D1Database, loanId: number): Promise<DiscordMessage | null> {
  try {
    const row = await db
      .prepare(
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
    if (!row) return null;
    return buildReturnMessage(
      { name: row.member_name, discord_id: row.discord_id },
      { id: row.equipment_id, name: row.equipment_name },
    );
  } catch {
    console.error("Discord 返却通知の準備に失敗しました");
    return null;
  }
}

// 作った返却通知を送る（応答の後に waitUntil で呼ぶ）。文が無ければ何もしない。
export async function sendReturnNotice(env: Env, message: DiscordMessage | null): Promise<void> {
  if (message === null) return;
  await notifyDiscord(env, message);
}

// 貸出の変更（返却日・備考）。借りた本人か管理者が、貸出中の行だけ変更できる。
// 返却日の延長は予約と重なると 409（latest_due_date つき）。返却日を未設定に戻すことはできない。
loanRoutes.patch("/api/loans/:id", requireAuth, async (c) => {
  const me = c.get("member");
  const loanId = parseId(c.req.param("id"));
  if (loanId === null) return c.json({ error: "貸出が見つかりません" }, 404);

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);
  const hasDue = "due_date" in body;
  const hasNote = "note" in body;
  if (!hasDue && !hasNote) return c.json({ error: "変更する項目を指定してください" }, 400);

  const today = jstToday();
  const sets: string[] = [];
  const values: (string | null)[] = [];
  let dueDate: string | null = null;
  if (hasDue) {
    if (body.due_date === null) return c.json({ error: "返却日は空にできません" }, 400);
    const parsed = parseDueDate(body.due_date, today);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    dueDate = parsed.value;
    sets.push("due_date = ?");
    values.push(dueDate);
  }
  if (hasNote) {
    const note = parseNote(body.note);
    if (!note.ok) return c.json({ error: note.error }, 400);
    sets.push("note = ?");
    values.push(note.value);
  }

  const loan = await c.env.DB.prepare("SELECT id, equipment_id, member_id, returned_at FROM loans WHERE id = ?")
    .bind(loanId)
    .first<{ id: number; equipment_id: string; member_id: number; returned_at: string | null }>();
  if (!loan) return c.json({ error: "貸出が見つかりません" }, 404);
  if (loan.member_id !== me.id && me.is_admin !== 1) {
    return c.json({ error: "自分の貸出だけ変更できます" }, 403);
  }
  if (loan.returned_at !== null) return c.json({ error: "返却済みの貸出は変更できません" }, 409);

  if (dueDate !== null) {
    const start = await firstConflictingReservationStart(c.env.DB, loan.equipment_id, dueDate, today);
    if (start !== null) {
      const detail = reservedDetail(start, today);
      return c.json({ error: detail.message, reason: "reserved", latest_due_date: detail.latest_due_date }, 409);
    }
  }

  // SET 句は固定の列名だけから組み立て、値はすべて bind する。
  try {
    const updated = await c.env.DB.prepare(
      `UPDATE loans SET ${sets.join(", ")} WHERE id = ? AND returned_at IS NULL
       RETURNING ${LOAN_COLUMNS}`,
    )
      .bind(...values, loanId)
      .first<LoanFullRow>();
    if (!updated) return c.json({ error: "返却済みの貸出は変更できません" }, 409);
    return c.json(updated);
  } catch (err) {
    // 上の確認の後に予約が入った競合。トリガー T4 が止める。
    if (err instanceof Error && err.message.includes("RESERVATION_CONFLICT")) {
      return c.json({ error: "予約と重なるため、この返却日にはできません", reason: "reserved" }, 409);
    }
    throw err;
  }
});

// 返却予定日までの残り日数の順に並べるための順位。超過 → 返却日が近い → 未設定。
function returnOrderGroup(daysLeft: number | null): number {
  if (daysLeft === null) return 2;
  return daysLeft < 0 ? 0 : 1;
}

// 自分の貸出中一覧（超過 → 返却日が近い順 → 未設定。同じ順位の中は借りた順）。
loanRoutes.get("/api/loans/mine", requireAuth, async (c) => {
  const me = c.get("member");
  const today = jstToday();
  const { results } = await c.env.DB.prepare(
    `SELECT l.id AS loan_id, l.equipment_id, e.name AS equipment_name, e.category, l.borrowed_at,
            l.due_date, l.note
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
      due_date: string | null;
      note: string | null;
    }>();

  const rows = results.map((row) => ({
    ...row,
    // 負は超過（-1 は 1 日超過）。未設定は null。
    days_left: row.due_date === null ? null : daysBetween(today, row.due_date),
  }));
  rows.sort((a, b) => {
    const groupA = returnOrderGroup(a.days_left);
    const groupB = returnOrderGroup(b.days_left);
    if (groupA !== groupB) return groupA - groupB;
    // 超過は超過日数の少ない順（days_left が大きい順）、それ以外は返却日が近い順。
    if (groupA === 0) return (b.days_left ?? 0) - (a.days_left ?? 0);
    if (groupA === 1) return (a.days_left ?? 0) - (b.days_left ?? 0);
    return 0;
  });
  return c.json(rows);
});
