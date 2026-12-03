import type { Env } from "../types";

// Discord OAuth2 と Guild Member API の薄いラッパー。
// 秘密情報（client_secret / access_token）はログにも例外メッセージにも出さない。

const AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const TOKEN_URL = "https://discord.com/api/oauth2/token";
const API_BASE = "https://discord.com/api";
const SCOPE = "identify guilds.members.read";
// 外部 API が固まっても Worker が待ち続けないよう上限を設ける。
const TIMEOUT_MS = 5000;

export type DiscordGuildMember = {
  user: { id: string; username: string; global_name: string | null };
  nick: string | null;
  roles: string[];
};

export function buildAuthorizeUrl(env: Env, state: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

// 認可コードをアクセストークンに交換する。失敗時は例外（本文・秘密情報は含めない）。
export async function exchangeCode(env: Env, code: string, redirectUri: string): Promise<string> {
  const body = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    client_secret: env.DISCORD_CLIENT_SECRET,
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Discord token exchange failed: HTTP ${res.status}`);

  const json = (await res.json()) as { access_token?: unknown };
  if (typeof json.access_token !== "string" || json.access_token === "") {
    throw new Error("Discord token response has no access_token");
  }
  return json.access_token;
}

// サーバー（ギルド）のメンバー情報を取得する。
// 404（サーバー未所属）は null。それ以外の失敗（通信エラー・想定外の応答）は例外にして、
// 「未所属」と誤表示しないようにする。
export async function fetchGuildMember(
  env: Env,
  accessToken: string,
): Promise<DiscordGuildMember | null> {
  const res = await fetch(`${API_BASE}/users/@me/guilds/${env.DISCORD_GUILD_ID}/member`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Discord guild member fetch failed: HTTP ${res.status}`);

  const json = (await res.json()) as Partial<{
    user: { id?: unknown; username?: unknown; global_name?: unknown };
    nick: unknown;
    roles: unknown;
  }>;
  const user = json.user;
  if (!user || typeof user.id !== "string" || typeof user.username !== "string") {
    throw new Error("Discord guild member response has no user");
  }
  if (!Array.isArray(json.roles) || !json.roles.every((r) => typeof r === "string")) {
    throw new Error("Discord guild member response has invalid roles");
  }
  return {
    user: {
      id: user.id,
      username: user.username,
      global_name: typeof user.global_name === "string" ? user.global_name : null,
    },
    nick: typeof json.nick === "string" ? json.nick : null,
    roles: json.roles as string[],
  };
}
