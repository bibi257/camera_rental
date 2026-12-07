// 機材の作成（ID の自動割り当てを含む）の共通処理。管理画面の機材追加と部員の一時的な機材で共有する。

import type { Context } from "hono";
import { ensureCategory } from "./categories";
import type { AppEnv } from "../types";

// 管理 API と部員の機材 API で共有する入力の検証。

export type JsonObject = Record<string, unknown>;

// JSON のオブジェクトだけ受け付ける。それ以外（配列・文字列・不正な JSON）は null。
export async function readObject(c: Context<AppEnv>): Promise<JsonObject | null> {
  const body: unknown = await c.req.json().catch(() => null);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  return body as JsonObject;
}

// 空白を除いて 1 文字以上の文字列。それ以外は null。
export function requiredText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export const INVALID = Symbol("invalid");

// 任意の文字列。未指定・null・空白だけは null（DB は NULL）。文字列以外は INVALID。
export function optionalText(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return INVALID;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

// 機材の名前・種類・備考の最大字数（絵文字なども 1 字と数える）。
// 一時的な機材は部員なら誰でも作れるため、極端に長い文字列で一覧や通知を壊されないようにする。
export const EQUIPMENT_NAME_MAX = 100;
export const EQUIPMENT_CATEGORY_MAX = 50;
export const EQUIPMENT_NOTE_MAX = 500;

// 字数（コードポイント数）が max を超えるか。
export function tooLong(text: string, max: number): boolean {
  return Array.from(text).length > max;
}

// 名前・種類・備考の字数を確認し、超えていれば利用者向けのエラー文を返す。問題なければ null。
// 値が空（undefined・null・空文字）の項目は確認しない。
export function lengthError(fields: {
  name?: string | null;
  category?: string | null;
  note?: string | null;
}): string | null {
  if (fields.name && tooLong(fields.name, EQUIPMENT_NAME_MAX)) {
    return `名前は ${EQUIPMENT_NAME_MAX} 字以内で入力してください`;
  }
  if (fields.category && tooLong(fields.category, EQUIPMENT_CATEGORY_MAX)) {
    return `種類は ${EQUIPMENT_CATEGORY_MAX} 字以内で入力してください`;
  }
  if (fields.note && tooLong(fields.note, EQUIPMENT_NOTE_MAX)) {
    return `備考は ${EQUIPMENT_NOTE_MAX} 字以内で入力してください`;
  }
  return null;
}

export type EquipmentRow = {
  id: string;
  name: string;
  category: string;
  condition: string;
  note: string | null;
  reference_url: string | null;
  temporary: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
};

// 機材の応答に含める列（保管場所 location は画面と API から外した）。
export const EQUIPMENT_COLUMNS =
  "id, name, category, condition, note, reference_url, temporary, created_by, created_at, updated_at";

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

export function idPrefixFor(category: string): string {
  return CATEGORY_PREFIX.get(category) ?? DEFAULT_ID_PREFIX;
}

// 接頭辞で始まる既存 ID の数値部分の集合。
async function usedNumbersWithPrefix(db: D1Database, prefix: string): Promise<Set<number>> {
  const { results } = await db
    .prepare("SELECT id FROM equipment WHERE substr(id, 1, ?) = ?")
    .bind(prefix.length, prefix)
    .all<{ id: string }>();
  const used = new Set<number>();
  for (const row of results) {
    const digits = /^\d+/.exec(row.id.slice(prefix.length));
    if (digits) used.add(Number(digits[0]));
  }
  return used;
}

// 使われていない一番小さい正の番号（EQ001 と EQ003 があれば 2）。
function smallestUnused(used: Set<number>): number {
  let n = 1;
  while (used.has(n)) n += 1;
  return n;
}

export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && err.message.includes("UNIQUE constraint failed");
}

export type NewEquipment = {
  name: string;
  category: string;
  note: string | null;
  referenceUrl: string | null;
  // 一時的な機材（部員が作成）のときだけ指定する。省略時は通常の機材（temporary=0, created_by=NULL）。
  temporary?: boolean;
  createdBy?: number | null;
  // 作成者 1 人あたりの一時的な機材の上限。指定すると、数えて上限未満のときだけ同じ文の中で追加する。
  // today（JST の YYYY-MM-DD）は「有効な予約」の判定に使う。
  creatorLimit?: { max: number; today: string };
};

// 上限に達していて追加しなかったことを表す値。
export const LIMIT_REACHED = Symbol("limit-reached");

// 作成者の一時的な機材のうち、上限に数えるものの数を返す SQL（引数は created_by, today）。
// 作成者本人が消せない機材（貸出中・有効な予約はないが、貸出・予約の履歴が残っているもの）は数えない。
// これらは本人には消せないため、数えると上限から抜け出せなくなる。
// 貸出中・有効な予約がある機材は、返却や予約の終了で空く（返却後は自動で消える）ので数える。
const COUNTED_TEMPORARY_SQL = `SELECT COUNT(*) FROM equipment t
  WHERE t.temporary = 1 AND t.created_by = ?
    AND (
      EXISTS (SELECT 1 FROM loans l WHERE l.equipment_id = t.id AND l.returned_at IS NULL)
      OR EXISTS (SELECT 1 FROM reservations r WHERE r.equipment_id = t.id AND r.status = 'active' AND r.end_date >= ?)
      OR (NOT EXISTS (SELECT 1 FROM loans l WHERE l.equipment_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.equipment_id = t.id))
    )`;

// 機材を 1 件作る（condition は available）。主キー競合は例外のまま投げる。
// 新しい種類名なら、種類の台帳の末尾に加える。
// creatorLimit を指定し、上限に達していれば何も追加せず LIMIT_REACHED を返す。
// 数えることと追加を 1 つの文で行うので、同時に送られても上限を超えない（D1 は書き込みを 1 文ずつ順に行う）。
export async function insertEquipment(
  db: D1Database,
  id: string,
  input: NewEquipment,
): Promise<EquipmentRow | typeof LIMIT_REACHED> {
  const values = [
    id,
    input.name,
    input.category,
    "available",
    input.note,
    input.referenceUrl,
    input.temporary ? 1 : 0,
    input.temporary ? (input.createdBy ?? null) : null,
  ];
  const columns = "id, name, category, condition, note, reference_url, temporary, created_by";
  const limit = input.creatorLimit;
  const statement = limit
    ? db
        .prepare(
          `INSERT INTO equipment (${columns})
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (${COUNTED_TEMPORARY_SQL}) < ?
           RETURNING ${EQUIPMENT_COLUMNS}`,
        )
        .bind(...values, input.createdBy ?? null, limit.today, limit.max)
    : db
        .prepare(
          `INSERT INTO equipment (${columns})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING ${EQUIPMENT_COLUMNS}`,
        )
        .bind(...values);
  const row = await statement.first<EquipmentRow>();
  if (!row) {
    if (limit) return LIMIT_REACHED;
    throw new Error("機材の登録に失敗しました");
  }
  await ensureCategory(db, input.category);
  return row;
}

// ID を自動で割り当てて機材を 1 件作る。接頭辞付きの既存 ID で使われていない一番小さい番号を使う
// （消えた番号は次の登録で再利用される）。競合したらその番号を使用済みにして再試行する。
// AUTO_ID_ATTEMPTS 回とも競合したら null。creatorLimit の上限に達していたら LIMIT_REACHED。
export async function insertEquipmentAutoId(
  db: D1Database,
  input: NewEquipment,
): Promise<EquipmentRow | typeof LIMIT_REACHED | null> {
  const prefix = idPrefixFor(input.category);
  const used = await usedNumbersWithPrefix(db, prefix);
  for (let attempt = 0; attempt < AUTO_ID_ATTEMPTS; attempt++) {
    const next = smallestUnused(used);
    const id = `${prefix}${String(next).padStart(3, "0")}`;
    try {
      return await insertEquipment(db, id, input);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      used.add(next);
    }
  }
  return null;
}
