-- 0002_equipment_image: 機材画像を D1 の BLOB として持つ（R2 は使わない）。
-- 画像は画面側で縮小してから送るため、1 件あたり 1MB 以下（API で検証）。
-- NULL = 画像なし。
ALTER TABLE equipment ADD COLUMN image_data BLOB;
-- 'image/jpeg' / 'image/png' / 'image/webp' のいずれか。image_data と同時に NULL / 値になる。
ALTER TABLE equipment ADD COLUMN image_type TEXT;

-- 注意: location 列（0001 で作成）は削除しない。データは残すが、画面と API では使わない。
