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
// 送られなかった項目は undefined で渡す。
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
};

// 機材を 1 件作る（condition は available）。主キー競合は例外のまま投げる。
// 新しい種類名なら、種類の台帳の末尾に加える。
export async function insertEquipment(db: D1Database, id: string, input: NewEquipment): Promise<EquipmentRow> {
  const row = await db
    .prepare(
      `INSERT INTO equipment (id, name, category, condition, note, reference_url, temporary, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING ${EQUIPMENT_COLUMNS}`,
    )
    .bind(
      id,
      input.name,
      input.category,
      "available",
      input.note,
      input.referenceUrl,
      input.temporary ? 1 : 0,
      input.temporary ? (input.createdBy ?? null) : null,
    )
    .first<EquipmentRow>();
  if (!row) throw new Error("機材の登録に失敗しました");
  await ensureCategory(db, input.category);
  return row;
}

// ID を自動で割り当てて機材を 1 件作る。接頭辞付きの既存 ID で使われていない一番小さい番号を使う
// （消えた番号は次の登録で再利用される）。競合したらその番号を使用済みにして再試行する。
// AUTO_ID_ATTEMPTS 回とも競合したら null。
export async function insertEquipmentAutoId(db: D1Database, input: NewEquipment): Promise<EquipmentRow | null> {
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
