// 日付の共通関数。新しい日付（due_date など）は Asia/Tokyo の暦日を "YYYY-MM-DD" で扱う。
// 日本は夏時間が無いので、UTC に +9 時間を足した日付部分が JST の暦日になる（設計書 §1）。

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

// "YYYY-MM-DD" を UTC 0 時の Date にする。形式が違う・実在しない日付なら null。
function parseDate(value: string): Date | null {
  if (!DATE_PATTERN.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

// 引数の時刻の JST 暦日（YYYY-MM-DD）。純粋関数。引数を省くと現在時刻。
export function jstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

// YYYY-MM-DD の形式で、実在する日付なら true。
export function isValidDate(value: unknown): value is string {
  return typeof value === "string" && parseDate(value) !== null;
}

// 日付に日数を足す（負数で引く）。date は検証済みの YYYY-MM-DD を渡すこと。
export function addDays(date: string, days: number): string {
  const base = parseDate(date);
  if (base === null) throw new Error(`不正な日付です: ${date}`);
  return new Date(base.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

// from から to までの日数（to - from）。to が from より前なら負。
export function daysBetween(from: string, to: string): number {
  const a = parseDate(from);
  const b = parseDate(to);
  if (a === null || b === null) throw new Error("不正な日付です");
  return Math.round((b.getTime() - a.getTime()) / DAY_MS);
}

// 表示用の月日だけ（曜日なし）。"2026-12-10" → "12/10"。
export function formatMonthDay(date: string): string {
  const d = parseDate(date);
  if (d === null) return date;
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

// 表示用の日付。"2026-12-10" → "12/10(木)"。
export function formatDueLabel(date: string): string {
  const d = parseDate(date);
  if (d === null) return date;
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WEEKDAYS[d.getUTCDay()]})`;
}
