// 機材の参照URL（任意）の検証。http:// または https:// で始まる URL だけを受け付ける。

export const REFERENCE_URL_MAX_LENGTH = 500;

export const REFERENCE_URL_INVALID = Symbol("reference-url-invalid");

export const REFERENCE_URL_ERROR =
  "参照URLは http:// または https:// で始まる 500 字以内の URL で入力してください。";

// 未指定・null・空白だけは null（DB は NULL）。文字列なら前後の空白を除いて検証する。
// 文字列以外・形式が不正・500 字超は REFERENCE_URL_INVALID。
export function parseReferenceUrl(value: unknown): string | null | typeof REFERENCE_URL_INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return REFERENCE_URL_INVALID;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > REFERENCE_URL_MAX_LENGTH) return REFERENCE_URL_INVALID;
  if (!/^https?:\/\//i.test(trimmed)) return REFERENCE_URL_INVALID;
  try {
    new URL(trimmed);
  } catch {
    return REFERENCE_URL_INVALID;
  }
  return trimmed;
}
