-- 0003_loan_details: 返却予定日・備考・予約（設計: SPEC-loan-details.md §2.2・§2.3）。
-- 要点:
--   - 予約は別テーブル reservations（1 行 = 1 機材 × 1 期間）。受け取ると loans 行が作られ status='fulfilled'。
--   - loans に due_date（返却予定日）・note（備考）・reservation_id（元の予約）・overdue_notified_at（超過通知の二重送信防止）を追加。
--   - 暦日列（due_date・start_date・end_date）は Asia/Tokyo の暦日 'YYYY-MM-DD'（時刻なし）。日時列（created_at 等）は従来どおり UTC。
--   - 二重貸出防止（idx_loans_active_equipment）と loans の CHECK は変えない。
--   - 期間の重なりはトリガー T1〜T8 で DB レベルに拒否する（理由コードを RAISE メッセージにする）。
--     T1 機材が available 以外なら貸出不可 / T2 貸出と有効予約の重なり / T3 受け取りの本人・期間
--     T4 延長と予約の重なり / T5 予約同士の重なり / T6 予約と貸出の重なり / T7 廃棄機材の予約
--     T8 予約の日付・機材・部員の変更、状態の巻き戻し / T9 loan の返却取り消し、機材・部員・予約の付け替え
--   - 既存の貸出中 loan は due_date = NULL のまま（値は推測で埋めない）。

-- 予約。1 行 = 1 機材 × 1 期間。受け取ると loans 行が作られ status='fulfilled' になる。
CREATE TABLE reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id TEXT NOT NULL REFERENCES equipment(id),
  member_id INTEGER NOT NULL REFERENCES members(id),
  -- 貸出予定日（受け取り開始日）と返却予定日。どちらも JST の暦日。
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(start_date) = start_date),
  end_date   TEXT NOT NULL CHECK (end_date   GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(end_date) = end_date),
  note TEXT CHECK (note IS NULL OR length(note) <= 200),
  -- active: 有効 / fulfilled: 受け取り済み（loan_id あり） / cancelled: 取り消し
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fulfilled', 'cancelled')),
  loan_id INTEGER REFERENCES loans(id),
  cancelled_at TEXT,
  cancelled_by_member_id INTEGER REFERENCES members(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (end_date >= start_date),
  CHECK ((status = 'fulfilled') = (loan_id IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE INDEX idx_reservations_equipment_active ON reservations(equipment_id, start_date) WHERE status = 'active';
CREATE INDEX idx_reservations_member_active    ON reservations(member_id, start_date)    WHERE status = 'active';

-- 返却予定日（JST 暦日）。NULL = 未設定（0003 以前の貸出、または旧形式の API で作った貸出）。
ALTER TABLE loans ADD COLUMN due_date TEXT
  CHECK (due_date IS NULL OR (due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(due_date) = due_date));
ALTER TABLE loans ADD COLUMN note TEXT CHECK (note IS NULL OR length(note) <= 200);
-- 予約から受け取った貸出なら元の予約。
ALTER TABLE loans ADD COLUMN reservation_id INTEGER REFERENCES reservations(id);
-- 返却超過の通知を送った日時（UTC）。二重送信防止。
ALTER TABLE loans ADD COLUMN overdue_notified_at TEXT;

-- 1 つの予約から作れる貸出は 1 件まで（二重受け取り防止）。
CREATE UNIQUE INDEX idx_loans_reservation ON loans(reservation_id) WHERE reservation_id IS NOT NULL;
-- 超過一覧・通知用。
CREATE INDEX idx_loans_active_due ON loans(due_date) WHERE returned_at IS NULL;

-- T1: 貸出は「貸出可能」な機材にしか作れない（API の事前チェックを DB でも保証。一括貸出で例外を出すため必須）
CREATE TRIGGER trg_loans_equipment_available BEFORE INSERT ON loans
WHEN (SELECT condition FROM equipment WHERE id = NEW.equipment_id) IS NOT 'available'
BEGIN SELECT RAISE(ABORT, 'EQUIPMENT_UNAVAILABLE'); END;

-- T2: 新しい貸出の期間 [今日, 返却予定日] が、他の有効な予約と重ならないこと（受け取る自分の予約は除く）
--     返却済みとして入る行（履歴の追加。returned_at 設定済み）は過去の貸出の記録なので対象外。
CREATE TRIGGER trg_loans_no_reservation_conflict BEFORE INSERT ON loans
WHEN NEW.returned_at IS NULL AND EXISTS (
  SELECT 1 FROM reservations r
  WHERE r.equipment_id = NEW.equipment_id AND r.status = 'active'
    AND r.id IS NOT NEW.reservation_id
    AND r.start_date <= COALESCE(NEW.due_date, '9999-12-31')
    AND date('now', '+9 hours') <= r.end_date
)
BEGIN SELECT RAISE(ABORT, 'RESERVATION_CONFLICT'); END;

-- T3: 予約からの受け取りは、本人の有効な予約で、期間内（start_date <= 今日 <= end_date）のときだけ
CREATE TRIGGER trg_loans_reservation_valid BEFORE INSERT ON loans
WHEN NEW.reservation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM reservations r
  WHERE r.id = NEW.reservation_id AND r.status = 'active'
    AND r.member_id = NEW.member_id AND r.equipment_id = NEW.equipment_id
    AND r.start_date <= date('now', '+9 hours') AND date('now', '+9 hours') <= r.end_date
)
BEGIN SELECT RAISE(ABORT, 'RESERVATION_INVALID'); END;

-- T4: 返却予定日の変更（延長）も、他人の予約と重ならないこと（貸出中のみ）
CREATE TRIGGER trg_loans_extend_no_conflict BEFORE UPDATE OF due_date ON loans
WHEN NEW.returned_at IS NULL AND EXISTS (
  SELECT 1 FROM reservations r
  WHERE r.equipment_id = NEW.equipment_id AND r.status = 'active'
    AND r.start_date <= COALESCE(NEW.due_date, '9999-12-31')
    AND date('now', '+9 hours') <= r.end_date
)
BEGIN SELECT RAISE(ABORT, 'RESERVATION_CONFLICT'); END;

-- T5: 予約同士が重ならないこと（二重予約防止）
CREATE TRIGGER trg_reservations_no_overlap BEFORE INSERT ON reservations
WHEN EXISTS (
  SELECT 1 FROM reservations r
  WHERE r.equipment_id = NEW.equipment_id AND r.status = 'active'
    AND r.start_date <= NEW.end_date AND NEW.start_date <= r.end_date
)
BEGIN SELECT RAISE(ABORT, 'RESERVATION_OVERLAP'); END;

-- T6: 予約が貸出中の期間と重ならないこと（返却予定日の翌日以降なら予約できる。未設定は終わり無し扱い）
CREATE TRIGGER trg_reservations_no_loan_conflict BEFORE INSERT ON reservations
WHEN EXISTS (
  SELECT 1 FROM loans l
  WHERE l.equipment_id = NEW.equipment_id AND l.returned_at IS NULL
    AND NEW.start_date <= COALESCE(l.due_date, '9999-12-31')
)
BEGIN SELECT RAISE(ABORT, 'LOAN_CONFLICT'); END;

-- T7: 廃棄済みの機材は予約できない（修理中は予約だけ可、受け取り時に T1 で止まる）
CREATE TRIGGER trg_reservations_equipment_ok BEFORE INSERT ON reservations
WHEN (SELECT condition FROM equipment WHERE id = NEW.equipment_id) IS NOT 'available'
 AND (SELECT condition FROM equipment WHERE id = NEW.equipment_id) IS NOT 'repair'
BEGIN SELECT RAISE(ABORT, 'EQUIPMENT_UNAVAILABLE'); END;

-- T8: 予約の日付と機材・部員は作成後に変えない（変更は「取り消し→作り直し」）。
--     status を cancelled/fulfilled から active に戻すことも禁止（T5 を迂回させない）。
CREATE TRIGGER trg_reservations_immutable BEFORE UPDATE ON reservations
WHEN NEW.start_date IS NOT OLD.start_date OR NEW.end_date IS NOT OLD.end_date
  OR NEW.equipment_id IS NOT OLD.equipment_id OR NEW.member_id IS NOT OLD.member_id
  OR (OLD.status <> 'active' AND NEW.status IS NOT OLD.status)
BEGIN SELECT RAISE(ABORT, 'RESERVATION_IMMUTABLE'); END;

-- T9: loan の返却取り消し（returned_at を NULL に戻す）と、機材・部員・予約の付け替えを禁止する。
--     返却取り消しを許すと T2 / idx_loans_active_equipment を迂回できるため。
--     正規の更新（返却 = returned_at に日時を入れる、due_date・note・overdue_notified_at の更新）は対象外。
CREATE TRIGGER trg_loans_immutable BEFORE UPDATE OF returned_at, equipment_id, member_id, reservation_id ON loans
WHEN (OLD.returned_at IS NOT NULL AND NEW.returned_at IS NULL)
  OR NEW.equipment_id IS NOT OLD.equipment_id
  OR NEW.member_id IS NOT OLD.member_id
  OR NEW.reservation_id IS NOT OLD.reservation_id
BEGIN SELECT RAISE(ABORT, 'LOAN_IMMUTABLE'); END;
