import { formatDueLabel, formatMonthDay } from "./dates";
import type { Env } from "../types";

// Discord Webhook への通知。失敗しても呼び出し元（貸出・返却）を失敗させない。
// Webhook URL は秘密情報なので、ログにも例外メッセージにも出さない。
//
// 通知は「content（1 行の要約）＋ Embed 1 つ（色分け・フィールドで構造化）」で送る。
// - content: 「📷 @A が 2 点を借りました」。メンション（<@ID>）は Embed の中では通知が飛ばないため、ここに置く。
//   スマホのプッシュ通知にもこの 1 行が出る。
// - Embed: 種類ごとの色の帯と、「部員」「返却予定／期間」「機材」のフィールド。
//   Embed 内の部員はメンションではなく名前で表示する（未キャッシュのユーザーが「@不明なユーザー」と出るのを避ける）。

// Discord 側の応答を待ちすぎないよう上限を設ける（discord.ts と同じ値）。
const TIMEOUT_MS = 5000;

// Discord の上限（フィールド値 1024 文字）。備考は長すぎると一覧性を損ねるので短めに切る。
const FIELD_VALUE_MAX = 1024;
const NOTE_MAX = 200;

// 種類ごとの色（Embed 左端の帯）。チャンネルを流し見したときに種類が色で分かるようにする。
export const COLORS = {
  borrow: 0x3b82f6, // 青: 貸出
  pickup: 0x06b6d4, // 水色: 予約の受け取り（貸出の一種）
  reserve: 0xa855f7, // 紫: 予約
  cancel: 0x9ca3af, // 灰: 予約の取り消し
  return: 0x22c55e, // 緑: 返却
} as const;

export type EmbedField = { name: string; value: string; inline?: boolean };
export type DiscordEmbed = {
  title: string;
  color: number;
  fields: EmbedField[];
  timestamp?: string;
};
export type DiscordMessage = { content: string; embeds: DiscordEmbed[] };

type MemberRef = { name: string; discord_id: string | null };

// 名前側のメンション記法を無効化する（サーバーニックネームに <@ID> 等が含まれても他人へメンションが飛ばないように）。
function plainName(name: string): string {
  return name.replace(/[<>@]/g, "");
}

// Embed 内の表示用。メンション記法に加えて Markdown の記号（太字・斜体・取り消し線・スポイラー・コード・リンク）を無効化し、
// 名前や備考に記号が含まれても表示が崩れないようにする。Embed の各行は「**」等で始まるので行頭の記法（> # -）は対象外。
// content はプッシュ通知に生の文字列で出るため、エスケープせず plainName だけを通す（現行どおり）。
function safe(text: string): string {
  return plainName(text).replace(/([\\*_~`|[\]])/g, "\\$1");
}

// discord_id があれば <@ID> でメンションし、なければ名前をそのまま出す（content 用）。
// discord_id は数字のときだけメンションに使う。
function mentionMember(member: MemberRef): string {
  return member.discord_id && /^\d+$/.test(member.discord_id) ? `<@${member.discord_id}>` : plainName(member.name);
}

// Embed 内の部員表示（名前。メンションにはしない）。
function memberName(member: MemberRef): string {
  return safe(member.name);
}

// Embed 用の機材表記「名前（ID）」。
function displayEquipment(equipment: { id: string; name: string }): string {
  return `${safe(equipment.name)}（${safe(equipment.id)}）`;
}

// content 用の機材表記（エスケープなし）。
function plainEquipment(equipment: { id: string; name: string }): string {
  return `${plainName(equipment.name)}（${equipment.id}）`;
}

// 備考は 1 行にまとめ、メンション記法を無効化して「備考: …」の行にする。備考がなければ null（行を出さない）。
function noteLine(note: string | null): string | null {
  if (!note) return null;
  const oneLine = note.replace(/\s*\n\s*/g, " ").trim();
  if (!oneLine) return null;
  const chars = Array.from(oneLine);
  const cut = chars.length > NOTE_MAX ? `${chars.slice(0, NOTE_MAX).join("")}…` : oneLine;
  return `　└ 備考: ${safe(cut)}`;
}

// 機材の一覧（1 機材 = 太字の行 ＋ 備考があれば字下げ行）。どの機材の備考かが分かるよう、備考は機材の直下に置く。
// フィールドの上限を超えるときは入るところまで載せ、「…ほか N 点」で締める。
function equipmentList(entries: { label: string; note: string | null }[]): string {
  const blocks = entries.map((entry) => {
    const note = noteLine(entry.note);
    return note === null ? entry.label : `${entry.label}\n${note}`;
  });
  const kept: string[] = [];
  let length = 0;
  for (let i = 0; i < blocks.length; i++) {
    const rest = blocks.length - i - 1;
    const tail = rest > 0 ? `\n…ほか ${rest} 点` : "";
    const added = (kept.length > 0 ? 1 : 0) + blocks[i].length;
    if (length + added + tail.length > FIELD_VALUE_MAX) {
      const more = `…ほか ${blocks.length - i} 点`;
      return kept.length > 0 ? `${kept.join("\n")}\n${more}` : more;
    }
    kept.push(blocks[i]);
    length += added;
  }
  return kept.join("\n");
}

// 期間の表示（曜日つき）。1 日だけなら 1 つの日付にまとめる。
function periodLabel(start: string, end: string): string {
  return start === end ? formatDueLabel(start) : `${formatDueLabel(start)} 〜 ${formatDueLabel(end)}`;
}

function embed(title: string, color: number, fields: EmbedField[], now: Date): DiscordEmbed {
  return { title, color, fields, timestamp: now.toISOString() };
}

export type BorrowedItem = { id: string; name: string; due_date: string | null; note: string | null };

// 純粋関数。貸出の通知。
// content: 「📷 @A が α7 III（CAM01）を借りました」／複数なら「📷 @A が 3 点を借りました」
// Embed: 部員・返却予定（全点同じ日のとき）・機材（返却日が違うときは行ごとに「〜12/10(木)」）。
export function buildBorrowMessage(member: MemberRef, items: BorrowedItem[], now: Date = new Date()): DiscordMessage {
  const who = mentionMember(member);
  const dueDates = new Set(items.map((item) => item.due_date));
  const sharedDue = dueDates.size === 1 ? items[0]?.due_date ?? null : null;
  const perItemDue = dueDates.size > 1;

  const content =
    items.length === 1
      ? `📷 ${who} が ${plainEquipment(items[0])}を借りました`
      : `📷 ${who} が ${items.length} 点を借りました`;

  const fields: EmbedField[] = [
    { name: "👤 部員", value: memberName(member), inline: true },
    {
      name: "📅 返却予定",
      value: sharedDue ? `**${formatDueLabel(sharedDue)}**` : perItemDue ? "機材ごと（下記）" : "未設定",
      inline: true,
    },
    {
      name: items.length === 1 ? "📦 機材" : `📦 機材（${items.length} 点）`,
      value: equipmentList(
        items.map((item) => ({
          label: `**${displayEquipment(item)}**${
            perItemDue ? ` 〜${item.due_date ? formatDueLabel(item.due_date) : "未設定"}` : ""
          }`,
          note: item.note,
        })),
      ),
    },
  ];
  return { content, embeds: [embed("貸出", COLORS.borrow, fields, now)] };
}

export type ReservedItem = {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
  note: string | null;
};

// 純粋関数。予約の通知。
// content: 「🗓️ @A が α7 III（CAM01）を予約しました」／複数なら「🗓️ @A が 2 点を予約しました」
// Embed: 部員・期間（全点同じとき）・機材（期間が違うときは行ごとに期間）。
export function buildReservationMessage(
  member: MemberRef,
  items: ReservedItem[],
  now: Date = new Date(),
): DiscordMessage {
  const who = mentionMember(member);
  const [first] = items;
  const shared = items.every((item) => item.start_date === first.start_date && item.end_date === first.end_date);

  const content =
    items.length === 1
      ? `🗓️ ${who} が ${plainEquipment(first)}を予約しました`
      : `🗓️ ${who} が ${items.length} 点を予約しました`;

  const fields: EmbedField[] = [
    { name: "👤 部員", value: memberName(member), inline: true },
    {
      name: "📅 期間",
      value: shared ? `**${periodLabel(first.start_date, first.end_date)}**` : "機材ごと（下記）",
      inline: true,
    },
    {
      name: items.length === 1 ? "📦 機材" : `📦 機材（${items.length} 点）`,
      value: equipmentList(
        items.map((item) => ({
          label: `**${displayEquipment(item)}**${shared ? "" : ` ${periodLabel(item.start_date, item.end_date)}`}`,
          note: item.note,
        })),
      ),
    },
  ];
  return { content, embeds: [embed("予約", COLORS.reserve, fields, now)] };
}

// 純粋関数。予約から受け取った貸出の通知（貸出と同じく返却予定日と備考を載せる）。
export function buildPickupMessage(member: MemberRef, item: BorrowedItem, now: Date = new Date()): DiscordMessage {
  const content = `📷 ${mentionMember(member)} が予約していた ${plainEquipment(item)}を受け取りました`;
  const fields: EmbedField[] = [
    { name: "👤 部員", value: memberName(member), inline: true },
    {
      name: "📅 返却予定",
      value: item.due_date ? `**${formatDueLabel(item.due_date)}**` : "未設定",
      inline: true,
    },
    { name: "📦 機材", value: equipmentList([{ label: `**${displayEquipment(item)}**`, note: item.note }]) },
  ];
  return { content, embeds: [embed("受け取り（予約から貸出）", COLORS.pickup, fields, now)] };
}

// 純粋関数。予約の取り消しの通知。取り消したのが予約者本人でないときは管理者を付ける（管理者にもメンション）。
export function buildReservationCancelMessage(
  owner: MemberRef,
  item: { id: string; name: string },
  period: { start_date: string; end_date: string },
  admin: MemberRef | null,
  now: Date = new Date(),
): DiscordMessage {
  const range =
    period.start_date === period.end_date
      ? formatMonthDay(period.start_date)
      : `${formatMonthDay(period.start_date)} 〜 ${formatMonthDay(period.end_date)}`;
  const base = `🗓️ ${mentionMember(owner)} の ${plainEquipment(item)}の予約を取り消しました`;
  const content = admin ? `${base}（管理者 ${mentionMember(admin)}）` : base;

  const fields: EmbedField[] = [
    { name: "👤 予約者", value: memberName(owner), inline: true },
    { name: "📅 期間", value: `~~${range}~~`, inline: true },
  ];
  if (admin) fields.push({ name: "🛡️ 取り消した管理者", value: memberName(admin), inline: true });
  fields.push({ name: "📦 機材", value: `**${displayEquipment(item)}**` });
  return { content, embeds: [embed("予約の取り消し", COLORS.cancel, fields, now)] };
}

// 純粋関数。返却の通知（主語は借りていた人）。
export function buildReturnMessage(
  member: MemberRef,
  equipment: { id: string; name: string },
  now: Date = new Date(),
): DiscordMessage {
  const content = `↩️ ${mentionMember(member)} が ${plainEquipment(equipment)}を返却しました`;
  const fields: EmbedField[] = [
    { name: "👤 部員", value: memberName(member), inline: true },
    { name: "📦 機材", value: `**${displayEquipment(equipment)}**`, inline: true },
  ];
  return { content, embeds: [embed("返却", COLORS.return, fields, now)] };
}

// Webhook へ { content, embeds } を POST する。
// DISCORD_WEBHOOK_URL が未設定なら何もしない。例外は投げず、失敗は状態だけを console.error に残す。
export async function notifyDiscord(env: Env, message: DiscordMessage): Promise<void> {
  const url = env.DISCORD_WEBHOOK_URL;
  if (!url) return;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // メンションはユーザー宛てだけに制限し、名前などに含まれる @everyone 等を無効化する。
      body: JSON.stringify({ ...message, allowed_mentions: { parse: ["users"] } }),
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
