import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import type { AppEnv } from "../types";

// 署名付きセッション Cookie。
// 形式: <base64url(JSON payload)>.<base64url(HMAC-SHA256 signature)>
// 署名対象は payload 部分の文字列。検証は WebCrypto の verify（内部で定数時間比較）を使う。

export const SESSION_COOKIE = "session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 2592000 = 30 日

export type SessionPayload = {
  memberId: number;
  // 有効期限（UNIX 時刻・秒）。
  exp: number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 不正な文字列なら null を返す（例外を外に出さない）。
function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const binary = atob(padded);
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

// シークレット未設定は設定ミスなので例外にする（検証失敗の 401 に隠さない）。
async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  if (!secret) throw new Error("COOKIE_SECRET が未設定です");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function isSessionPayload(value: unknown): value is SessionPayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.memberId === "number" &&
    Number.isInteger(v.memberId) &&
    v.memberId > 0 &&
    typeof v.exp === "number" &&
    Number.isFinite(v.exp)
  );
}

// 鍵（secret）は sessionSecret(c.env) を渡す。
export async function signSession(
  memberId: number,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const payload: SessionPayload = { memberId, exp: nowSeconds + SESSION_TTL_SECONDS };
  const payloadPart = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await hmacKey(secret, "sign");
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payloadPart)));
  return `${payloadPart}.${toBase64Url(signature)}`;
}

// 検証に成功したら payload を返す。形式不正・署名不一致・期限切れは null。鍵（secret）は sessionSecret(c.env) を渡す。
export async function verifySession(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<SessionPayload | null> {
  const key = await hmacKey(secret, "verify");
  const [payloadPart, signaturePart, extra] = token.split(".");
  if (!payloadPart || !signaturePart || extra !== undefined) return null;

  const signature = fromBase64Url(signaturePart);
  if (!signature) return null;
  const valid = await crypto.subtle.verify("HMAC", key, signature, encoder.encode(payloadPart));
  if (!valid) return null;

  // 署名が正しいことを確認してから payload を解釈する。
  const bytes = fromBase64Url(payloadPart);
  if (!bytes) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!isSessionPayload(payload)) return null;
  if (payload.exp <= nowSeconds) return null;
  return payload;
}

// 発行時の属性: HttpOnly、Secure、SameSite=Lax、Path=/、Max-Age=30 日。
const COOKIE_ATTRIBUTES = {
  httpOnly: true,
  secure: true,
  sameSite: "Lax" as const,
  path: "/",
};

// 仮ログインが有効な環境で、COOKIE_SECRET の後ろに足す印。
// 区切りに NUL を使うのは、COOKIE_SECRET（ランダムな英数字などの文字列）に含まれない文字で、
// 「COOKIE_SECRET + 印」が別の COOKIE_SECRET の値と偶然一致しないようにするため。別の文字に変えないこと。
const DEV_LOGIN_KEY_SUFFIX = "\u0000dev-login-session";

// セッションの署名に使う鍵。signSession / verifySession には、必ずこの関数を通した鍵を渡す（c.env.COOKIE_SECRET を直接渡さない）。
// 仮ログイン（dev-login）が有効な環境（ローカル・プレビュー）では、COOKIE_SECRET に印を足した別の鍵にする。
// プレビューの COOKIE_SECRET が本番と同じ値でも、このコード以降のプレビューで発行した Cookie は本番で検証に通らない（保険）。
// 本番の鍵は COOKIE_SECRET のまま（既存のログインは切れない）。
// COOKIE_SECRET が空なら空のまま返し、署名・検証の側で設定ミスとして例外にする。
export function sessionSecret(env: AppEnv["Bindings"]): string {
  if (!env.COOKIE_SECRET) return "";
  return env.ENABLE_DEV_LOGIN === "1" ? env.COOKIE_SECRET + DEV_LOGIN_KEY_SUFFIX : env.COOKIE_SECRET;
}

export async function setSessionCookie(c: Context<AppEnv>, memberId: number): Promise<void> {
  const token = await signSession(memberId, sessionSecret(c.env));
  setCookie(c, SESSION_COOKIE, token, { ...COOKIE_ATTRIBUTES, maxAge: SESSION_TTL_SECONDS });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, COOKIE_ATTRIBUTES);
}

export function readSessionToken(c: Context<AppEnv>): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}
