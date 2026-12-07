-- 0005_categories: 種類（カテゴリ）の台帳。管理者が並び替え・削除できるようにする。
-- 要点:
--   - 種類は従来どおり equipment.category の文字列で持つ（機材側は変えない）。
--     この表は「表示する種類と、その並び順」を持つ台帳。
--   - 初期投入: 機材で使われている種類を、従来の表示順（名前順）で sort_order を振って入れる。
--     「その他」は機材になくても必ず入れる（種類の削除で機材の移し先になるため）。
--   - 台帳にない種類が機材に残っていても API は落とさない（末尾に名前順で足す）。
--     機材の追加・更新で新しい種類名が来たら、その場で末尾に追加する（アプリ側で行う）。

CREATE TABLE categories (
  name TEXT PRIMARY KEY CHECK (length(trim(name)) > 0),
  sort_order INTEGER NOT NULL
);

INSERT INTO categories (name, sort_order)
SELECT name, ROW_NUMBER() OVER (ORDER BY name)
FROM (
  SELECT DISTINCT category AS name FROM equipment
  UNION
  SELECT 'その他'
);
