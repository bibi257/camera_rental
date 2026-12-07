-- 0007_temporary_equipment: 部員が作る一時的な機材（種類は「その他」に固定）。
-- 要点:
--   - temporary = 1 は部員が作った一時的な機材。通常の機材は 0 のまま。
--   - created_by は作成した部員（members.id）。通常の機材は NULL。
--     削除の権限（作成者本人と管理者）を判定するために使う。
--   - 貸出・予約の仕組みは通常の機材と同じ（列の追加だけで、既存の行の意味は変えない）。

ALTER TABLE equipment ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0 CHECK (temporary IN (0, 1));
ALTER TABLE equipment ADD COLUMN created_by INTEGER REFERENCES members(id);
