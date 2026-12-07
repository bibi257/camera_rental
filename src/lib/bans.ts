// 部員ごとの貸出禁止（member_bans）。機材 1 点、または種類単位で禁止する。
// 実際の拒否は DB のトリガー（0004 の T10・T11）が行う。ここは理由の特定と画面表示用。

export const BANNED_MESSAGE = "この機材は借りられない設定になっています。管理者に確認してください。";

// 部員がこの機材を禁止されているか（機材そのもの、またはその種類）。
export async function isBanned(db: D1Database, memberId: number, equipmentId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM member_bans b
       WHERE b.member_id = ?
         AND (b.equipment_id = ? OR b.category = (SELECT category FROM equipment WHERE id = ?))
       LIMIT 1`,
    )
    .bind(memberId, equipmentId, equipmentId)
    .first<{ hit: number }>();
  return row !== null;
}
