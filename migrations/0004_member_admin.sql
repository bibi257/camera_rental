-- 0004_member_admin: 部員の削除（論理削除）と、部員ごとの貸出禁止。
-- 要点:
--   - 削除は members.deleted_at に日時を入れるだけ（行は消さない。貸出・予約の履歴を残すため）。
--     削除済みの部員は一覧に出さず、ログインもできない（同じ Discord アカウントで入り直しても弾く）。
--   - 一時停止は従来の is_active = 0 のまま（名前を変えただけ）。
--   - 貸出禁止は member_bans（1 行 = 1 部員 × 機材 1 点 または 種類 1 つ）。
--     種類での禁止は equipment.category の文字列と一致する機材すべてに効く。
--   - 禁止はトリガー T10・T11 で DB レベルに拒否する（貸出・受け取り・予約のどれも通さない）。

ALTER TABLE members ADD COLUMN deleted_at TEXT;

CREATE TABLE member_bans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id),
  equipment_id TEXT REFERENCES equipment(id),
  category TEXT CHECK (category IS NULL OR length(trim(category)) > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- 機材か種類のどちらか一方だけを指定する。
  CHECK ((equipment_id IS NULL) <> (category IS NULL))
);
CREATE UNIQUE INDEX idx_member_bans_equipment ON member_bans(member_id, equipment_id) WHERE equipment_id IS NOT NULL;
CREATE UNIQUE INDEX idx_member_bans_category  ON member_bans(member_id, category)     WHERE category IS NOT NULL;

-- T10 禁止された機材・種類は借りられない（受け取りも含む）。
CREATE TRIGGER trg_loans_member_not_banned BEFORE INSERT ON loans
WHEN EXISTS (
  SELECT 1 FROM member_bans b
  WHERE b.member_id = NEW.member_id
    AND (b.equipment_id = NEW.equipment_id
         OR b.category = (SELECT category FROM equipment WHERE id = NEW.equipment_id))
)
BEGIN SELECT RAISE(ABORT, 'MEMBER_BANNED'); END;

-- T11 禁止された機材・種類は予約できない。
CREATE TRIGGER trg_reservations_member_not_banned BEFORE INSERT ON reservations
WHEN EXISTS (
  SELECT 1 FROM member_bans b
  WHERE b.member_id = NEW.member_id
    AND (b.equipment_id = NEW.equipment_id
         OR b.category = (SELECT category FROM equipment WHERE id = NEW.equipment_id))
)
BEGIN SELECT RAISE(ABORT, 'MEMBER_BANNED'); END;
