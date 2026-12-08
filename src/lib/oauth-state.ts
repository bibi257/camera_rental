import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import type { AppEnv } from "../types";

// OAuth の state（CSRF 対策）を入れる短命の Cookie。
// 形式: <state>.<HMAC-SHA256(state) を 16 進数で表したもの>
// 署名鍵は COOKIE_SECRET。用途が違うので、署名対象には接頭辞を付ける。
// セッションと違い sessionSecret は通さない（10 分で切れ、ログインの途中でしか使わないため、環境で鍵を分ける必要がない）。

export const OAUTH_STATE_COOKIE = "oauth_state";
const STATE_TTL_SECONDS = 10 * 60;
// /auth/login と /auth/callback の両方に届けばよいので Path=/auth にする。
const COOKIE_ATTRIBUTES = {
  httpOnly: true,
  secure: true,
  sameSite: "Lax" as const,
  path: "/auth",
};

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(text: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(text)) return null;
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function signedMessage(state: string): Uint8Array {
  return encoder.encode(`oauth_state:${state}`);
}

// 新しい state を作り、署名付き Cookie として保存して state 文字列を返す。
export async function issueOAuthState(c: Context<AppEnv>): Promise<string> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const state = toHex(random);
  const key = await hmacKey(c.env.COOKIE_SECRET, "sign");
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedMessage(state)));
  setCookie(c, OAUTH_STATE_COOKIE, `${state}.${toHex(signature)}`, {
    ...COOKIE_ATTRIBUTES,
    maxAge: STATE_TTL_SECONDS,
  });
  return state;
}

// Cookie の署名を検証して state を返す。無い・壊れている・署名不一致なら null。
export async function readOAuthState(c: Context<AppEnv>): Promise<string | null> {
  const value = getCookie(c, OAUTH_STATE_COOKIE);
  if (!value) return null;
  const [state, signaturePart, extra] = value.split(".");
  if (!state || !signaturePart || extra !== undefined) return null;
  const signature = fromHex(signaturePart);
  if (!signature) return null;
  const key = await hmacKey(c.env.COOKIE_SECRET, "verify");
  const valid = await crypto.subtle.verify("HMAC", key, signature, signedMessage(state));
  return valid ? state : null;
}

export function clearOAuthState(c: Context<AppEnv>): void {
  deleteCookie(c, OAUTH_STATE_COOKIE, COOKIE_ATTRIBUTES);
}
