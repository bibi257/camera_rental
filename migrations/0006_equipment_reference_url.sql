-- 0006_equipment_reference_url: 機材の参照URL（任意）。NULL = 未設定。
ALTER TABLE equipment ADD COLUMN reference_url TEXT;
