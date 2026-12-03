import type { Env } from "../types";

// Discord Webhook への通知。失敗しても呼び出し元（貸出・返却）を失敗させない。
// Webhook URL は秘密情報なので、ログにも例外メッセージにも出さない。

// Discord 側の応答を待ちすぎないよう上限を設ける（discord.ts と同じ値）。
const TIMEOUT_MS = 5000;

export type LoanAction = "borrow" | "return";

// 純粋関数。通知文を組み立てる。
// discord_id があれば <@ID> でメンションし、なければ名前をそのまま出す。
export function buildLoanMessage(
  action: LoanAction,
  member: { name: string; discord_id: string | null },
  equipment: { id: string; name: string },
): string {
  // discord_id は数字のときだけメンションに使う。名前側はメンション記法を無効化する
  // （サーバーニックネームに <@ID> 等が含まれても他人へメンションが飛ばないように）。
  const safeName = member.name.replace(/[<>@]/g, "");
  const who =
    member.discord_id && /^\d+$/.test(member.discord_id)
      ? `<@${member.discord_id}>`
      : safeName;
  const target = `${equipment.id}（${equipment.name}）`;
  if (action === "borrow") {
    return `📷 ${who} が ${target}を借りました`;
  }
  return `↩️ ${who} が ${target}を返却しました`;
}

// Webhook へ { content } を POST する。
// DISCORD_WEBHOOK_URL が未設定なら何もしない。例外は投げず、失敗は状態だけを console.error に残す。
export async function notifyDiscord(env: Env, content: string): Promise<void> {
  const url = env.DISCORD_WEBHOOK_URL;
  if (!url) return;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // メンションはユーザー宛てだけに制限し、名前などに含まれる @everyone 等を無効化する。
      body: JSON.stringify({ content, allowed_mentions: { parse: ["users"] } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`Discord webhook failed: HTTP ${res.status}`);
    }
  } catch (err) {
    // エラーメッセージには URL が混ざる可能性があるため、種類（名前）だけを記録する。
    const kind = err instanceof Error ? err.name : "unknown";
    console.error(`Discord webhook request error: ${kind}`);
  }
}
