-- ============================================================
-- ローカル開発専用のシードデータ。本番（--remote）には投入しないこと。
-- 含まれる discord_id はすべてダミー値で、実在する Discord アカウントとは無関係。
-- 実行: npx wrangler d1 execute DB --local --file seeds/local.sql
-- 再実行可能: すべて INSERT OR IGNORE で、既存データを消したり書き換えたりしない。
-- （万一本番で実行しても、実データを削除しないための安全設計。）
-- ============================================================

-- 部員: 管理者 1 名 + 一般部員 2 名。
INSERT OR IGNORE INTO members (id, discord_id, name, is_admin, is_active) VALUES
  (1, '100000000000000001', '管理者 太郎', 1, 1),
  (2, '100000000000000002', '部員 花子', 0, 1),
  (3, '100000000000000003', '部員 次郎', 0, 1);

-- 機材: 種類を分散させ、1 点は修理中（condition = 'repair'）にしておく。
INSERT OR IGNORE INTO equipment (id, name, category, location, condition, note) VALUES
  ('CAM01', 'Nikon Z6', 'カメラ', '部室 棚A', 'available', NULL),
  ('CAM02', 'Canon EOS R6', 'カメラ', '部室 棚A', 'available', NULL),
  ('LEN01', '24-70mm F2.8', 'レンズ', '部室 棚B', 'available', NULL),
  ('TRI01', '三脚', 'その他', '部室 棚C', 'repair', '脚のロックが緩いため修理中'),
  ('MIC01', 'ワイヤレスマイク', '音響', '部室 棚B', 'available', NULL);

-- 貸出中のサンプル: 部員 花子が CAM01 を借りている（returned_at は NULL のまま）。
-- CAM01 に貸出中の行がすでにある場合は何もしない。
INSERT INTO loans (equipment_id, member_id, borrowed_at, returned_at, returned_by_member_id)
SELECT 'CAM01', 2, datetime('now'), NULL, NULL
WHERE NOT EXISTS (
  SELECT 1 FROM loans WHERE equipment_id = 'CAM01' AND returned_at IS NULL
);
