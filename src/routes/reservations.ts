import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { BANNED_MESSAGE, isBanned } from "../lib/bans";
import { addDays, daysBetween, formatDueLabel, isValidDate, jstToday } from "../lib/dates";
import {
  buildPickupMessage,
  buildReservationCancelMessage,
  buildReservationMessage,
  notifyDiscord,
} from "../lib/webhook";
import type { ReservedItem } from "../lib/webhook";
import { LOAN_COLUMNS, asObject, parseId, parseNote, sendInBackground } from "./loans";
import type { AppEnv, Env, Member } from "../types";

// 予約の上限（設計書 §4.3）: 借りる日は明日から 60 日先まで、期間（返却日 − 借りる日）は最大 30 日、一度に 10 点まで。
const MAX_RESERVE_ITEMS = 10;
const MAX_START_DAYS_AHEAD = 60;
const MAX_PERIOD_DAYS = 30;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

type ReservationRow = {
  id: number;
  equipment_id: string;
  member_id: number;
  start_date: string;
  end_date: string;
  note: string | null;
  status: "active" | "fulfilled" | "cancelled";
  loan_id: number | null;
  cancelled_at: string | null;
  cancelled_by_member_id: number | null;
  created_at: string;
};
const RESERVATION_COLUMNS =
  "id, equipment_id, member_id, start_date, end_date, note, status, loan_id, cancelled_at, cancelled_by_member_id, created_at";

// 予約の作成でトリガー（T1 機材 / T5 予約同士 / T6 貸出）が出す理由コードと、外部キー違反（存在しない機材）。
const RESERVATION_REJECTION =
  /EQUIPMENT_UNAVAILABLE|RESERVATION_OVERLAP|LOAN_CONFLICT|MEMBER_BANNED|FOREIGN KEY constraint failed/;

// 受け取りでトリガー（T1 機材 / T2 予約との重なり / T3 受け取りの本人・期間）が出す理由コード。
const PICKUP_REJECTION = /EQUIPMENT_UNAVAILABLE|RESERVATION_CONFLICT|RESERVATION_INVALID/;

export type ReservationFailure = {
  equipment_id: string;
  reason: "not_found" | "banned" | "unavailable" | "reserved" | "lent_until" | "changed";
  message: string;
  // lent_until のとき、この日以降の借りる日なら予約できる（返却日が未設定なら null）。
  available_from?: string | null;
};

type Period = { start: string; end: string };
type ReservationInput = { equipmentId: string; start: string; end: string; note: string | null };
type InsertResult =
  | { ok: true; reservations: ReservationRow[] }
  | { ok: false; failures: ReservationFailure[] };

// 借りる日と返却日を検証する（予約は未来の日付だけ。返却日は借りる日以降で、期間は最大 30 日）。
function parsePeriod(startRaw: unknown, endRaw: unknown, today: string): Parsed<Period> {
  if (startRaw === undefined || startRaw === null) return { ok: false, error: "借りる日を指定してください" };
  if (!isValidDate(startRaw)) {
    return { ok: false, error: "借りる日は YYYY-MM-DD 形式の実在する日付で指定してください" };
  }
  if (startRaw <= today) return { ok: false, error: "予約は明日以降の日付で指定してください" };
  if (startRaw > addDays(today, MAX_START_DAYS_AHEAD)) {
    return { ok: false, error: `予約は ${MAX_START_DAYS_AHEAD} 日先までです` };
  }
  if (endRaw === undefined || endRaw === null) return { ok: false, error: "返却日を指定してください" };
  if (!isValidDate(endRaw)) {
    return { ok: false, error: "返却日は YYYY-MM-DD 形式の実在する日付で指定してください" };
  }
  if (endRaw < startRaw) return { ok: false, error: "返却日は借りる日以降にしてください" };
  if (daysBetween(startRaw, endRaw) > MAX_PERIOD_DAYS) {
    return { ok: false, error: `予約できる期間は最大 ${MAX_PERIOD_DAYS} 日です` };
  }
  return { ok: true, value: { start: startRaw, end: endRaw } };
}

// 予約リクエストを検証する。items は機材ごとの上書き（借りる日・返却日・備考。API だけの機能）。
function parseReservationRequest(body: Record<string, unknown>, today: string): Parsed<ReservationInput[]> {
  const ids: unknown = body.equipment_ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    return { ok: false, error: "機材を 1 点以上選んでください" };
  }
  if (ids.length > MAX_RESERVE_ITEMS) {
    return { ok: false, error: `一度に予約できるのは ${MAX_RESERVE_ITEMS} 点までです` };
  }
  if (!ids.every((id): id is string => typeof id === "string" && id !== "")) {
    return { ok: false, error: "equipment_ids は機材 ID の文字列の配列で指定してください" };
  }
  if (new Set(ids).size !== ids.length) {
    return { ok: false, error: "同じ機材を複数回選ぶことはできません" };
  }

  const period = parsePeriod(body.start_date, body.end_date, today);
  if (!period.ok) return period;
  const note = parseNote(body.note);
  if (!note.ok) return note;

  const overrides = new Map<string, { period: Period; note?: string | null }>();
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
      // 上書きは借りる日・返却日のどちらか片方だけでもよい。もう片方は共通の値を使う。
      const itemPeriod = parsePeriod(
        "start_date" in entry ? entry.start_date : period.value.start,
        "end_date" in entry ? entry.end_date : period.value.end,
        today,
      );
      if (!itemPeriod.ok) return itemPeriod;
      const override: { period: Period; note?: string | null } = { period: itemPeriod.value };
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
      const own = override ? override.period : period.value;
      return {
        equipmentId,
        start: own.start,
        end: own.end,
        note: override?.note !== undefined ? override.note : note.value,
      };
    }),
  };
}

// バッチが失敗した後に、機材ごとの理由を特定する。判定の順序は 存在 → 禁止（T11）→ T7 → T5 → T6。
async function diagnoseReservation(
  db: D1Database,
  memberId: number,
  input: ReservationInput,
): Promise<ReservationFailure | null> {
  const equipment = await db
    .prepare("SELECT condition FROM equipment WHERE id = ?")
    .bind(input.equipmentId)
    .first<{ condition: string }>();
  if (!equipment) return { equipment_id: input.equipmentId, reason: "not_found", message: "機材が見つかりません" };
  if (await isBanned(db, memberId, input.equipmentId)) {
    return { equipment_id: input.equipmentId, reason: "banned", message: BANNED_MESSAGE };
  }
  if (equipment.condition === "retired") {
    return { equipment_id: input.equipmentId, reason: "unavailable", message: "この機材は予約できません" };
  }

  const overlap = await db
    .prepare(
      `SELECT start_date, end_date FROM reservations
       WHERE equipment_id = ? AND status = 'active' AND start_date <= ? AND ? <= end_date
       ORDER BY start_date LIMIT 1`,
    )
    .bind(input.equipmentId, input.end, input.start)
    .first<{ start_date: string; end_date: string }>();
  if (overlap) {
    const range = `${formatDueLabel(overlap.start_date)}〜${formatDueLabel(overlap.end_date)}`;
    return {
      equipment_id: input.equipmentId,
      reason: "reserved",
      message: `${range} に予約があります。期間をずらしてください`,
    };
  }

  // 貸出中（未返却）と重なる。返却日が未設定の貸出は終わり無しとして扱う（設計書 §2.3）。
  const loan = await db
    .prepare(
      `SELECT due_date FROM loans
       WHERE equipment_id = ? AND returned_at IS NULL AND ? <= COALESCE(due_date, '9999-12-31')
       LIMIT 1`,
    )
    .bind(input.equipmentId, input.start)
    .first<{ due_date: string | null }>();
  if (loan) {
    if (loan.due_date === null) {
      return {
        equipment_id: input.equipmentId,
        reason: "lent_until",
        message: "返却日が未設定の貸出があるため、予約できません",
        available_from: null,
      };
    }
    const availableFrom = addDays(loan.due_date, 1);
    return {
      equipment_id: input.equipmentId,
      reason: "lent_until",
      message: `貸出中のため、${formatDueLabel(availableFrom)} 以降の日付で予約してください`,
      available_from: availableFrom,
    };
  }
  return null;
}

// 予約の作成。機材ごとに素の INSERT を作り、DB.batch（1 トランザクション）で流す。
// 1 件でもトリガーで失敗すれば全件が取り消される（全部成功か全部失敗）。
async function insertReservations(
  db: D1Database,
  memberId: number,
  inputs: ReservationInput[],
): Promise<InsertResult> {
  try {
    const results = await db.batch<ReservationRow>(
      inputs.map((input) =>
        db
          .prepare(
            `INSERT INTO reservations (equipment_id, member_id, start_date, end_date, note)
             VALUES (?, ?, ?, ?, ?) RETURNING ${RESERVATION_COLUMNS}`,
          )
          .bind(input.equipmentId, memberId, input.start, input.end, input.note),
      ),
    );
    return { ok: true, reservations: results.map((result) => result.results[0]) };
  } catch (err) {
    if (!(err instanceof Error && RESERVATION_REJECTION.test(err.message))) throw err;
  }

  const failures: ReservationFailure[] = [];
  for (const input of inputs) {
    const failure = await diagnoseReservation(db, memberId, input);
    if (failure) failures.push(failure);
  }
  if (failures.length === 0) {
    // 診断の時点では理由が見つからない（ほかの操作と競合した）。
    return {
      ok: false,
      failures: inputs.map((input) => ({
        equipment_id: input.equipmentId,
        reason: "changed",
        message: "ほかの操作と重なったため予約できませんでした。もう一度お試しください。",
      })),
    };
  }
  return { ok: false, failures };
}

// 予約の通知を 1 通にまとめて送る。備考がある機材は「備考: …」を付ける。失敗しても予約の結果は変えない。
async function notifyReserved(env: Env, member: Member, reservations: ReservationRow[]): Promise<void> {
  try {
    const ids = reservations.map((r) => r.id);
    const placeholders = ids.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT r.start_date, r.end_date, r.note, e.id AS equipment_id, e.name AS equipment_name
       FROM reservations r
       JOIN equipment e ON e.id = r.equipment_id
       WHERE r.id IN (${placeholders})
       ORDER BY r.id ASC`,
    )
      .bind(...ids)
      .all<{
        start_date: string;
        end_date: string;
        note: string | null;
        equipment_id: string;
        equipment_name: string;
      }>();
    const items: ReservedItem[] = results.map((row) => ({
      id: row.equipment_id,
      name: row.equipment_name,
      start_date: row.start_date,
      end_date: row.end_date,
      note: row.note,
    }));
    await notifyDiscord(env, buildReservationMessage(member, items));
  } catch {
    console.error("Discord 予約通知の準備に失敗しました");
  }
}

// 予約の取り消しの通知。取り消したのが予約者本人でないときだけ管理者を付ける。
async function notifyCancelled(
  env: Env,
  owner: { name: string; discord_id: string | null },
  item: { id: string; name: string },
  period: { start_date: string; end_date: string },
  admin: Member | null,
): Promise<void> {
  try {
    await notifyDiscord(
      env,
      buildReservationCancelMessage(owner, item, period, admin ? { name: admin.name, discord_id: admin.discord_id } : null),
    );
  } catch {
    console.error("Discord 予約取消通知の準備に失敗しました");
  }
}

// 受け取りの通知。貸出と同じく返却予定日を付け、予約の備考があれば「備考: …」を付ける。
async function notifyPickedUp(
  env: Env,
  member: Member,
  item: { id: string; name: string; due_date: string; note: string | null },
): Promise<void> {
  try {
    await notifyDiscord(
      env,
      buildPickupMessage(member, { id: item.id, name: item.name, due_date: item.due_date, note: item.note }),
    );
  } catch {
    console.error("Discord 受け取り通知の準備に失敗しました");
  }
}

export const reservationRoutes = new Hono<AppEnv>();

// 予約: 機材を未来の期間で押さえる。旧形式はなく、{ reservations: [...] } を返す。
reservationRoutes.post("/api/reservations", requireAuth, async (c) => {
  const me = c.get("member");
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  const parsed = parseReservationRequest(body, jstToday());
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const result = await insertReservations(c.env.DB, me.id, parsed.value);
  if (!result.ok) {
    return c.json(
      { error: "予約できない機材があるため、予約できませんでした。", failures: result.failures },
      409,
    );
  }
  sendInBackground(c, notifyReserved(c.env, me, result.reservations));
  return c.json({ reservations: result.reservations }, 201);
});

// 予約の取り消し。予約者本人か管理者。有効（active）な予約だけ取り消せる。
reservationRoutes.post("/api/reservations/:id/cancel", requireAuth, async (c) => {
  const me = c.get("member");
  const reservationId = parseId(c.req.param("id"));
  if (reservationId === null) return c.json({ error: "予約が見つかりません" }, 404);

  const row = await c.env.DB.prepare(
    `SELECT r.id, r.equipment_id, r.member_id, r.start_date, r.end_date, r.status,
            e.name AS equipment_name, m.name AS member_name, m.discord_id AS member_discord_id
     FROM reservations r
     JOIN equipment e ON e.id = r.equipment_id
     JOIN members m ON m.id = r.member_id
     WHERE r.id = ?`,
  )
    .bind(reservationId)
    .first<{
      id: number;
      equipment_id: string;
      member_id: number;
      start_date: string;
      end_date: string;
      status: string;
      equipment_name: string;
      member_name: string;
      member_discord_id: string | null;
    }>();
  if (!row) return c.json({ error: "予約が見つかりません" }, 404);
  if (row.member_id !== me.id && me.is_admin !== 1) {
    return c.json({ error: "自分の予約だけ取り消せます" }, 403);
  }
  if (row.status !== "active") return c.json({ error: "この予約は取り消せません（有効な予約ではありません）" }, 409);

  // WHERE に status = 'active' を入れて、同時に取り消された場合の二重更新を防ぐ。
  const cancelled = await c.env.DB.prepare(
    `UPDATE reservations SET status = 'cancelled', cancelled_at = datetime('now'), cancelled_by_member_id = ?
     WHERE id = ? AND status = 'active'
     RETURNING ${RESERVATION_COLUMNS}`,
  )
    .bind(me.id, reservationId)
    .first<ReservationRow>();
  if (!cancelled) return c.json({ error: "この予約は取り消せません（有効な予約ではありません）" }, 409);

  const admin = row.member_id !== me.id ? me : null;
  sendInBackground(
    c,
    notifyCancelled(
      c.env,
      { name: row.member_name, discord_id: row.member_discord_id },
      { id: row.equipment_id, name: row.equipment_name },
      { start_date: row.start_date, end_date: row.end_date },
      admin,
    ),
  );
  return c.json(cancelled);
});

// 受け取り: 予約者本人が、開始日以降に押す。loan を作り、予約を fulfilled にする（1 バッチ）。
// 返却予定日は予約の終了日、備考は予約の備考。期間・本人・有効性は T3 でも守る。
reservationRoutes.post("/api/reservations/:id/pickup", requireAuth, async (c) => {
  const me = c.get("member");
  const reservationId = parseId(c.req.param("id"));
  if (reservationId === null) return c.json({ error: "予約が見つかりません" }, 404);

  const row = await c.env.DB.prepare(
    `SELECT r.id, r.equipment_id, r.member_id, r.start_date, r.end_date, r.note, r.status,
            e.name AS equipment_name
     FROM reservations r
     JOIN equipment e ON e.id = r.equipment_id
     WHERE r.id = ?`,
  )
    .bind(reservationId)
    .first<{
      id: number;
      equipment_id: string;
      member_id: number;
      start_date: string;
      end_date: string;
      note: string | null;
      status: string;
      equipment_name: string;
    }>();
  if (!row) return c.json({ error: "予約が見つかりません" }, 404);
  if (row.member_id !== me.id) return c.json({ error: "自分の予約だけ受け取れます" }, 403);
  if (row.status !== "active") {
    return c.json({ error: "この予約は受け取れません（取り消し済みか、受け取り済みです）" }, 409);
  }

  const today = jstToday();
  if (row.start_date > today) {
    return c.json({ error: `${formatDueLabel(row.start_date)} から受け取れます` }, 409);
  }
  if (row.end_date < today) return c.json({ error: "予約の期間が過ぎています" }, 409);

  try {
    const results = await c.env.DB.batch<{ id: number; equipment_id: string; due_date: string | null }>([
      c.env.DB.prepare(
        `INSERT INTO loans (equipment_id, member_id, due_date, note, reservation_id)
         VALUES (?, ?, ?, ?, ?) RETURNING ${LOAN_COLUMNS}`,
      ).bind(row.equipment_id, me.id, row.end_date, row.note, row.id),
      c.env.DB.prepare(
        "UPDATE reservations SET status = 'fulfilled', loan_id = last_insert_rowid() WHERE id = ? AND status = 'active'",
      ).bind(row.id),
    ]);
    const loan = results[0].results[0];
    sendInBackground(
      c,
      notifyPickedUp(c.env, me, {
        id: row.equipment_id,
        name: row.equipment_name,
        due_date: row.end_date,
        note: row.note,
      }),
    );
    return c.json(loan, 201);
  } catch (err) {
    if (err instanceof Error) {
      if (err.message.includes("MEMBER_BANNED")) {
        return c.json({ error: BANNED_MESSAGE }, 403);
      }
      if (PICKUP_REJECTION.test(err.message)) {
        return c.json({ error: "今はこの予約を受け取れません。機材や予約の状態を確認してください。" }, 409);
      }
      // 同じ予約からの二重受け取り（idx_loans_reservation）。
      if (err.message.includes("loans.reservation_id")) {
        return c.json({ error: "この予約は受け取り済みです" }, 409);
      }
      // 機材に未返却の貸出が残っている（idx_loans_active_equipment）。
      if (err.message.includes("UNIQUE constraint failed")) {
        return c.json({ error: "前の貸出が未返却のため、借りられません" }, 409);
      }
    }
    throw err;
  }
});

// 自分の有効な予約（返却日が今日以降）を、開始日の早い順に返す。can_pickup は受け取れる日かどうか。
reservationRoutes.get("/api/reservations/mine", requireAuth, async (c) => {
  const me = c.get("member");
  const today = jstToday();
  const { results } = await c.env.DB.prepare(
    `SELECT r.id AS reservation_id, r.equipment_id, e.name AS equipment_name, e.category,
            r.start_date, r.end_date, r.note
     FROM reservations r
     JOIN equipment e ON e.id = r.equipment_id
     WHERE r.member_id = ? AND r.status = 'active' AND r.end_date >= ?
     ORDER BY r.start_date ASC, r.id ASC`,
  )
    .bind(me.id, today)
    .all<{
      reservation_id: number;
      equipment_id: string;
      equipment_name: string;
      category: string;
      start_date: string;
      end_date: string;
      note: string | null;
    }>();

  return c.json(results.map((row) => ({ ...row, can_pickup: row.start_date <= today })));
});

// 機材の今日以降の埋まっている期間（貸出中と有効な予約）。名前と備考（note）を出す。
// 返却日が未設定の貸出は end_date を null（無期限）にする。
reservationRoutes.get("/api/equipment/:id/schedule", requireAuth, async (c) => {
  const equipmentId = c.req.param("id");
  const today = jstToday();

  const exists = await c.env.DB.prepare("SELECT id FROM equipment WHERE id = ?")
    .bind(equipmentId)
    .first<{ id: string }>();
  if (!exists) return c.json({ error: "機材が見つかりません" }, 404);

  const { results } = await c.env.DB.prepare(
    `SELECT 'loan' AS kind, m.name AS member_name, ? AS start_date, l.due_date AS end_date, l.note AS note
     FROM loans l
     JOIN members m ON m.id = l.member_id
     WHERE l.equipment_id = ? AND l.returned_at IS NULL
     UNION ALL
     SELECT 'reservation' AS kind, m.name AS member_name, r.start_date, r.end_date, r.note AS note
     FROM reservations r
     JOIN members m ON m.id = r.member_id
     WHERE r.equipment_id = ? AND r.status = 'active' AND r.end_date >= ?
     ORDER BY start_date ASC`,
  )
    .bind(today, equipmentId, equipmentId, today)
    .all<{
      kind: "loan" | "reservation";
      member_name: string;
      start_date: string;
      end_date: string | null;
      note: string | null;
    }>();

  return c.json(results);
});
