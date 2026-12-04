import { formatDueLabel, formatMonthDay } from "./dates";
import type { Env } from "../types";

// Discord Webhook への通知。失敗しても呼び出し元（貸出・返却）を失敗させない。
// Webhook URL は秘密情報なので、ログにも例外メッセージにも出さない。

// Discord 側の応答を待ちすぎないよう上限を設ける（discord.ts と同じ値）。
const TIMEOUT_MS = 5000;

// 名前側のメンション記法を無効化する（サーバーニックネームに <@ID> 等が含まれても他人へメンションが飛ばないように）。
function plainName(name: string): string {
  return name.replace(/[<>@]/g, "");
}

// discord_id があれば <@ID> でメンションし、なければ名前をそのまま出す。
// discord_id は数字のときだけメンションに使う。
function displayMember(member: { name: string; discord_id: string | null }): string {
  return member.discord_id && /^\d+$/.test(member.discord_id)
    ? `<@${member.discord_id}>`
    : plainName(member.name);
}

function displayEquipment(equipment: { id: string; name: string }): string {
  return `${plainName(equipment.name)}（${equipment.id}）`;
}

export type BorrowedItem = { id: string; name: string; due_date: string | null };

// 純粋関数。貸出の通知文を組み立てる。備考は載せない。
// 1 点: 「📷 @A が α7 III（CAM01）を借りました（返却予定 12/10(木)）」
// 複数: 1 通にまとめ、同じ返却日なら見出しに、違う返却日なら行ごとに返却日を付ける。
export function buildBorrowMessage(
  member: { name: string; discord_id: string | null },
  items: BorrowedItem[],
): string {
  const who = displayMember(member);

  if (items.length === 1) {
    const [item] = items;
    const due = item.due_date ? `（返却予定 ${formatDueLabel(item.due_date)}）` : "";
    return `📷 ${who} が ${displayEquipment(item)}を借りました${due}`;
  }

  const dueDates = new Set(items.map((item) => item.due_date));
  const sharedDue = dueDates.size === 1 ? items[0].due_date : null;
  const header = `📷 ${who} が ${items.length} 点を借りました${
    sharedDue ? `（返却予定 ${formatDueLabel(sharedDue)}）` : ""
  }`;
  const lines = items.map((item) => {
    const due = !sharedDue && item.due_date ? `（返却予定 ${formatDueLabel(item.due_date)}）` : "";
    return `・${displayEquipment(item)}${due}`;
  });
  return [header, ...lines].join("\n");
}

export type ReservedItem = { id: string; name: string; start_date: string; end_date: string };

// 期間の表示（曜日つき）。1 日だけなら 1 つの日付にまとめる。
function periodLabel(start: string, end: string): string {
  return start === end ? formatDueLabel(start) : `${formatDueLabel(start)}〜${formatDueLabel(end)}`;
}

// 純粋関数。予約の通知文。備考は載せない。
// 1 点: 「🗓️ @A が CAM01（α7 III）を予約しました（12/12(金)〜12/14(日)）」
// 複数: 1 通にまとめ、期間が全部同じなら見出しに、違うなら行ごとに期間を付ける。
export function buildReservationMessage(
  member: { name: string; discord_id: string | null },
  items: ReservedItem[],
): string {
  const who = displayMember(member);

  if (items.length === 1) {
    const [item] = items;
    return `🗓️ ${who} が ${displayEquipment(item)}を予約しました（${periodLabel(item.start_date, item.end_date)}）`;
  }

  const [first] = items;
  const shared = items.every((item) => item.start_date === first.start_date && item.end_date === first.end_date);
  const header = `🗓️ ${who} が ${items.length} 点を予約しました${
    shared ? `（${periodLabel(first.start_date, first.end_date)}）` : ""
  }`;
  const lines = items.map((item) => {
    const period = shared ? "" : `（${periodLabel(item.start_date, item.end_date)}）`;
    return `・${displayEquipment(item)}${period}`;
  });
  return [header, ...lines].join("\n");
}

// 純粋関数。予約から受け取った貸出の通知文（貸出と同じく返却予定日を付ける）。
export function buildPickupMessage(
  member: { name: string; discord_id: string | null },
  item: BorrowedItem,
): string {
  const due = item.due_date ? `（返却予定 ${formatDueLabel(item.due_date)}）` : "";
  return `📷 ${displayMember(member)} が予約していた ${displayEquipment(item)}を借りました${due}`;
}

// 純粋関数。予約の取り消しの通知文。取り消したのが予約者本人でないときは管理者を付ける。
export function buildReservationCancelMessage(
  owner: { name: string; discord_id: string | null },
  item: { id: string; name: string },
  period: { start_date: string; end_date: string },
  admin: { name: string; discord_id: string | null } | null,
): string {
  const range =
    period.start_date === period.end_date
      ? formatMonthDay(period.start_date)
      : `${formatMonthDay(period.start_date)}〜${formatMonthDay(period.end_date)}`;
  const base = `🗓️ ${displayMember(owner)} の ${displayEquipment(item)}の予約（${range}）を取り消しました`;
  return admin ? `${base}（管理者 ${displayMember(admin)}）` : base;
}

// 純粋関数。返却の通知文を組み立てる（主語は借りていた人）。
export function buildReturnMessage(
  member: { name: string; discord_id: string | null },
  equipment: { id: string; name: string },
): string {
  return `↩️ ${displayMember(member)} が ${displayEquipment(equipment)}を返却しました`;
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
