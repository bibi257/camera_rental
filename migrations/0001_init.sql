-- 0001_init: 初期スキーマ（部活用機材貸出アプリ）
-- 対象: Cloudflare D1 / SQLite。外部キー制約（REFERENCES）を有効に使う前提。
-- 日時はすべて datetime('now') による UTC の "YYYY-MM-DD HH:MM:SS" 文字列。

-- 部員。Discord アカウントと紐づけ、管理者フラグと在籍フラグを持つ。
CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Discord ユーザー ID。OAuth 連携前の部員は NULL を許容する。
  discord_id TEXT UNIQUE,
  name TEXT NOT NULL,
  -- 1 のとき管理者（機材の登録・状態変更などを行える）。
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  -- 0 は退部など。過去の貸出履歴を消さずに利用停止するためのフラグ。
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 機材。ID は CAM01 のような人が読める文字列を主キーにする。
CREATE TABLE equipment (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- カテゴリ（カメラ・レンズ・音響・その他など）。自由記述。
  category TEXT NOT NULL,
  -- 保管場所（部室の棚など）。任意。
  location TEXT,
  -- 貸出可否の状態。repair は修理中、retired は廃棄・引退済み。
  condition TEXT NOT NULL DEFAULT 'available'
    CHECK (condition IN ('available', 'repair', 'retired')),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 貸出履歴。1 行 = 1 回の貸出。returned_at IS NULL の行が「貸出中」。
CREATE TABLE loans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id TEXT NOT NULL REFERENCES equipment(id),
  -- 借りた部員。
  member_id INTEGER NOT NULL REFERENCES members(id),
  borrowed_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- NULL = 貸出中。返却時に日時を入れる。
  returned_at TEXT,
  -- 返却を処理した部員（本人以外が返却する場合があるため member_id とは別に持つ）。
  returned_by_member_id INTEGER REFERENCES members(id),
  -- 空文字などの不正な返却日時で「返却済み」を装い、二重貸出防止をすり抜けることを防ぐ。
  -- 日付として妥当な形式で、かつ貸出日時以降であること。
  CHECK (returned_at IS NULL OR (
    returned_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
    AND returned_at >= borrowed_at
  ))
);

-- 二重貸出防止: 同じ機材について「貸出中（returned_at IS NULL）」の行は 1 件までにする。
-- 部分インデックスなので、返却済みの履歴行は何件あっても制約に触れない。
CREATE UNIQUE INDEX idx_loans_active_equipment
  ON loans(equipment_id) WHERE returned_at IS NULL;

-- 補助: 部員ごとの貸出中一覧（「自分が借りているもの」）を引くための部分インデックス。
CREATE INDEX idx_loans_member_active
  ON loans(member_id) WHERE returned_at IS NULL;
