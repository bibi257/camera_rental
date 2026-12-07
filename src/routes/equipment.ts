import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { jstToday } from "../lib/dates";
import { FALLBACK_CATEGORY, listCategories } from "../lib/categories";
import { blobToArrayBuffer } from "../lib/equipment-image";
import {
  INVALID,
  insertEquipmentAutoId,
  lengthError,
  optionalText,
  readObject,
  requiredText,
} from "../lib/equipment-create";
import { purgeTemporaryEquipment } from "../lib/temporary-equipment";
import type { AppEnv } from "../types";

type EquipmentRow = {
  id: string;
  name: string;
  category: string;
  condition: "available" | "repair" | "retired";
  note: string | null;
  // 参照URL（未設定は NULL）。
  reference_url: string | null;
  // 一時的な機材（部員が作成）なら 1。通常の機材は 0。
  temporary: number;
  // 作成した部員の members.id。通常の機材は NULL。
  created_by: number | null;
  // 画像があれば 1、なければ 0（SQLite の真偽値）。画像本体は含めない。
  has_image: number;
  // ログイン中の部員がこの機材（または種類）を貸出禁止されていれば 1。
  restricted: number;
  // 未返却の貸出がなければ NULL（LEFT JOIN）。
  loan_id: number | null;
  borrower_name: string | null;
  borrowed_at: string | null;
  // 未返却の貸出の返却予定日（未設定・貸出なしは NULL）。
  due_date: string | null;
  // 未返却の貸出の備考（なしは NULL）。部員全員に見える。
  loan_note: string | null;
  // 次の有効な予約（今日より後に終わるものの中で最も早いもの）。無ければ NULL。
  next_member_id: number | null;
  next_start_date: string | null;
  next_end_date: string | null;
  next_member_name: string | null;
};

// 機材の状態（設計書 §3.1 の優先順）。today は JST の暦日（YYYY-MM-DD）。
// 廃棄 → 返却超過 → 貸出中 → 修理中 → 予約あり（今日を含む予約）→ 貸出可能。
// reservedNow は「今日を含む有効な予約がある」こと。
export function equipmentStatus(
  condition: EquipmentRow["condition"],
  lent: boolean,
  dueDate: string | null,
  today: string,
  reservedNow = false,
): "retired" | "overdue" | "lent" | "repair" | "reserved" | "available" {
  if (condition === "retired") return "retired";
  if (lent) return dueDate !== null && dueDate < today ? "overdue" : "lent";
  if (condition === "repair") return "repair";
  if (reservedNow) return "reserved";
  return "available";
}

export const equipmentRoutes = new Hono<AppEnv>();

// 部員 1 人が同時に持てる一時的な機材の数（管理者は対象外）。
const TEMPORARY_PER_MEMBER_MAX = 10;

// 機材一覧（id 順）。?category= で種類を絞り込む。
equipmentRoutes.get("/api/equipment", requireAuth, async (c) => {
  // 空文字の ?category= は「絞り込みなし」と同じ扱い。
  const category = c.req.query("category") || null;
  const today = jstToday();
  const me = c.get("member");

  // 未返却の貸出は機材ごとに高々 1 件（部分ユニークインデックス）なので、JOIN で行が増えない。
  // 次の予約は機材ごとに 1 件（今日以降に終わる有効な予約の中で最も早いもの）を相関サブクエリで取る。
  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.name, e.category, e.condition, e.note, e.reference_url,
            e.temporary, e.created_by,
            (e.image_data IS NOT NULL) AS has_image,
            EXISTS (SELECT 1 FROM member_bans b
                    WHERE b.member_id = ? AND (b.equipment_id = e.id OR b.category = e.category)) AS restricted,
            l.id AS loan_id, l.borrowed_at, l.due_date, l.note AS loan_note, m.name AS borrower_name,
            nr.member_id AS next_member_id, nr.start_date AS next_start_date,
            nr.end_date AS next_end_date, rm.name AS next_member_name
     FROM equipment e
     LEFT JOIN loans l ON l.equipment_id = e.id AND l.returned_at IS NULL
     LEFT JOIN members m ON m.id = l.member_id
     LEFT JOIN reservations nr ON nr.id = (
       SELECT r.id FROM reservations r
       WHERE r.equipment_id = e.id AND r.status = 'active' AND r.end_date >= ?
       ORDER BY r.start_date, r.id
       LIMIT 1
     )
     LEFT JOIN members rm ON rm.id = nr.member_id
     LEFT JOIN categories cat ON cat.name = e.category
     WHERE (? IS NULL OR e.category = ?)
     ORDER BY (cat.sort_order IS NULL), cat.sort_order, e.category, e.id`,
  )
    .bind(me.id, today, category, category)
    .all<EquipmentRow>();

  return c.json(
    results.map(
      ({
        loan_id,
        borrower_name,
        borrowed_at,
        due_date,
        loan_note,
        has_image,
        restricted,
        temporary,
        next_member_id,
        next_start_date,
        next_end_date,
        next_member_name,
        ...item
      }) => {
        // 今日を含む予約があるか（有効な予約どうしは重ならないので、最も早い予約が今日を含めば今の予約）。
        const reservedNow = next_start_date !== null && next_start_date <= today;
        return {
          ...item,
          has_image: has_image === 1,
          restricted: restricted === 1,
          temporary: temporary === 1,
          status: equipmentStatus(item.condition, loan_id !== null, due_date, today, reservedNow),
          due_date,
          loan_id,
          loan_note,
          borrower_name,
          borrowed_at,
          next_reservation:
            next_start_date === null || next_end_date === null
              ? null
              : {
                  start_date: next_start_date,
                  end_date: next_end_date,
                  mine: next_member_id === me.id,
                  member_name: next_member_name,
                },
        };
      },
    ),
  );
});

// 機材画像。画像があれば保存されたバイナリを返す。なければ 404。
// 差し替えがすぐ反映されるよう、ブラウザにはキャッシュさせず毎回取り直させる（画像は小さい）。
equipmentRoutes.get("/api/equipment/:id/image", requireAuth, async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT image_data, image_type FROM equipment WHERE id = ?",
  )
    .bind(c.req.param("id"))
    .first<{ image_data: unknown; image_type: string | null }>();

  const bytes = row ? blobToArrayBuffer(row.image_data) : null;
  if (!row || !bytes || !row.image_type) {
    return c.json({ error: "画像が見つかりません" }, 404);
  }

  return new Response(bytes, {
    headers: {
      "Content-Type": row.image_type,
      "Cache-Control": "private, no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// 種類の一覧（台帳の並び順。台帳にない種類は末尾に名前順で足す）。
equipmentRoutes.get("/api/categories", requireAuth, async (c) => {
  return c.json(await listCategories(c.env.DB));
});

// 部員が一時的な機材を作る。種類は「その他」に固定（入力では変えられない）。
// 名前・備考の検証と ID の自動割り当ては管理画面の機材追加と同じ処理を使う。
equipmentRoutes.post("/api/equipment/temporary", requireAuth, async (c) => {
  const me = c.get("member");
  const body = await readObject(c);
  if (!body) return c.json({ error: "リクエストの形式が正しくありません" }, 400);

  const name = requiredText(body.name);
  if (name === null) return c.json({ error: "名前を入力してください。" }, 400);
  const note = optionalText(body.note);
  if (note === INVALID) return c.json({ error: "備考は文字列で指定してください" }, 400);
  const tooLongMessage = lengthError({ name, note });
  if (tooLongMessage) return c.json({ error: tooLongMessage }, 400);

  // 部員 1 人が持てる一時的な機材の数を制限する（返却で自動的に消えるので、通常は数件で足りる）。管理者は対象外。
  if (me.is_admin !== 1) {
    const owned = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM equipment WHERE temporary = 1 AND created_by = ?",
    )
      .bind(me.id)
      .first<{ n: number }>();
    if ((owned?.n ?? 0) >= TEMPORARY_PER_MEMBER_MAX) {
      return c.json(
        {
          error: `一時的な機材は 1 人 ${TEMPORARY_PER_MEMBER_MAX} 点までです。使わないものを削除してから追加してください。`,
        },
        409,
      );
    }
  }

  const row = await insertEquipmentAutoId(c.env.DB, {
    name,
    category: FALLBACK_CATEGORY,
    note,
    referenceUrl: null,
    temporary: true,
    createdBy: me.id,
  });
  if (!row) {
    return c.json(
      { error: "機材 ID を自動で割り当てられませんでした。もう一度お試しください。" },
      409,
    );
  }
  return c.json(row, 201);
});

// 部員が作った一時的な機材を削除する。削除できるのは作成者本人と管理者だけ。
// 貸出中・有効な予約がある機材は削除できない（管理者でも 409）。貸出・予約の履歴があると、作成者本人は消せないので 409。
// 管理者は履歴と禁止設定を先に消してから機材を消す（purgeTemporaryEquipment）。
// 通常の機材（temporary = 0）はこの API では消せない（404）。
equipmentRoutes.delete("/api/equipment/temporary/:id", requireAuth, async (c) => {
  const me = c.get("member");
  const id = c.req.param("id");
  const today = jstToday();

  const target = await c.env.DB.prepare("SELECT temporary, created_by FROM equipment WHERE id = ?")
    .bind(id)
    .first<{ temporary: number; created_by: number | null }>();
  if (!target || target.temporary !== 1) {
    return c.json({ error: "一時的な機材が見つかりません" }, 404);
  }
  if (me.is_admin !== 1 && target.created_by !== me.id) {
    return c.json({ error: "削除できるのは作成した部員と管理者だけです" }, 403);
  }

  const state = await c.env.DB.prepare(
    `SELECT
       EXISTS (SELECT 1 FROM loans WHERE equipment_id = ? AND returned_at IS NULL) AS lent,
       EXISTS (SELECT 1 FROM reservations WHERE equipment_id = ? AND status = 'active' AND end_date >= ?) AS reserved,
       EXISTS (SELECT 1 FROM loans WHERE equipment_id = ?)
         OR EXISTS (SELECT 1 FROM reservations WHERE equipment_id = ?) AS has_history`,
  )
    .bind(id, id, today, id, id)
    .first<{ lent: number; reserved: number; has_history: number }>();
  if (state?.lent === 1) return c.json({ error: "貸出中の機材は削除できません" }, 409);
  if (state?.reserved === 1) return c.json({ error: "予約がある機材は削除できません" }, 409);
  // 管理者は履歴があっても消せる（履歴と禁止設定は purge で一緒に消す）。作成者本人は従来どおり履歴があると消せない。
  if (me.is_admin !== 1 && state?.has_history === 1) {
    return c.json({ error: "貸出・予約の履歴がある機材は削除できません" }, 409);
  }

  // 履歴・禁止設定・機材を一括で消す。貸出中・有効な予約がないことは purge の各文でも確認される。
  const deleted = await purgeTemporaryEquipment(c.env.DB, id, today);
  if (!deleted) {
    return c.json({ error: "状態が変わったため削除できませんでした。もう一度お試しください。" }, 409);
  }
  return c.json({ ok: true });
});
