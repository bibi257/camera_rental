// 機材を履歴（loans・reservations）と貸出禁止（member_bans）ごと消す共通処理。
// 管理者の手動削除（通常・一時的）と、一時的な機材の返却後の自動削除の両方で使う。

// 機材を消してよい条件（ここでは貸出中・有効な予約を見ない。呼び出し側が判定する）。
// 削除の各文に同じ条件を付け、確認と削除の間に新しい貸出・予約が入っても消さないようにする。
// onlyTemporary のときは一時的な機材（temporary = 1）だけを対象にする。
function purgeGuard(onlyTemporary: boolean): string {
  const target = onlyTemporary
    ? "SELECT 1 FROM equipment WHERE id = ? AND temporary = 1"
    : "SELECT 1 FROM equipment WHERE id = ?";
  return `EXISTS (${target})
  AND NOT EXISTS (SELECT 1 FROM loans WHERE equipment_id = ? AND returned_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM reservations WHERE equipment_id = ? AND status = 'active' AND end_date >= ?)`;
}

// 機材を履歴・禁止設定ごと削除する。貸出中・今日以降の有効な予約があれば何も消さず false。
// 戻り値は機材を消せたかどうか。例外は投げる（呼び出し側が扱う）。
export async function purgeEquipment(
  db: D1Database,
  equipmentId: string,
  today: string,
  onlyTemporary: boolean,
): Promise<boolean> {
  const guard = purgeGuard(onlyTemporary);
  const guardArgs = [equipmentId, equipmentId, equipmentId, today];
  // 循環する外部キー（reservations.loan_id ⇄ loans.reservation_id）があるため、
  // 制約の確認を文ごとではなく commit 時にまとめて行う。同じ batch（1 トランザクション）内で完結する。
  const results = await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = ON"),
    db.prepare(`DELETE FROM member_bans WHERE equipment_id = ? AND ${guard}`).bind(equipmentId, ...guardArgs),
    db.prepare(`DELETE FROM loans WHERE equipment_id = ? AND ${guard}`).bind(equipmentId, ...guardArgs),
    db.prepare(`DELETE FROM reservations WHERE equipment_id = ? AND ${guard}`).bind(equipmentId, ...guardArgs),
    db.prepare(`DELETE FROM equipment WHERE id = ? AND ${guard}`).bind(equipmentId, ...guardArgs),
  ]);
  return (results[results.length - 1].meta.changes ?? 0) > 0;
}

// 一時的な機材を履歴・禁止設定ごと削除する。
export function purgeTemporaryEquipment(db: D1Database, equipmentId: string, today: string): Promise<boolean> {
  return purgeEquipment(db, equipmentId, today, true);
}

// 返却の後に、返却された機材が一時的な機材なら自動で消す。失敗しても返却の結果は変えない（例外は握りつぶす）。
// 有効な予約が残っていれば消さない。その予約で貸し出されて返却されるとき、あらためて判定される。
export async function purgeReturnedTemporary(db: D1Database, equipmentId: string, today: string): Promise<void> {
  try {
    const row = await db
      .prepare("SELECT temporary FROM equipment WHERE id = ?")
      .bind(equipmentId)
      .first<{ temporary: number }>();
    if (row?.temporary !== 1) return;
    await purgeTemporaryEquipment(db, equipmentId, today);
  } catch (err) {
    console.error("返却後の一時的な機材の削除に失敗しました", err);
  }
}
