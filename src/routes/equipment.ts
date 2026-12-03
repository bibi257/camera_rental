import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { blobToArrayBuffer } from "../lib/equipment-image";
import type { AppEnv } from "../types";

type EquipmentRow = {
  id: string;
  name: string;
  category: string;
  condition: "available" | "repair" | "retired";
  note: string | null;
  // 画像があれば 1、なければ 0（SQLite の真偽値）。画像本体は含めない。
  has_image: number;
  // 未返却の貸出がなければ NULL（LEFT JOIN）。
  loan_id: number | null;
  borrower_name: string | null;
  borrowed_at: string | null;
};

export const equipmentRoutes = new Hono<AppEnv>();

// 機材一覧（id 順）。?category= で種類を絞り込む。
equipmentRoutes.get("/api/equipment", requireAuth, async (c) => {
  // 空文字の ?category= は「絞り込みなし」と同じ扱い。
  const category = c.req.query("category") || null;

  // 未返却の貸出は機材ごとに高々 1 件（部分ユニークインデックス）なので、JOIN で行が増えない。
  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.name, e.category, e.condition, e.note,
            (e.image_data IS NOT NULL) AS has_image,
            l.id AS loan_id, l.borrowed_at, m.name AS borrower_name
     FROM equipment e
     LEFT JOIN loans l ON l.equipment_id = e.id AND l.returned_at IS NULL
     LEFT JOIN members m ON m.id = l.member_id
     WHERE (? IS NULL OR e.category = ?)
     ORDER BY e.id`,
  )
    .bind(category, category)
    .all<EquipmentRow>();

  return c.json(
    results.map(({ loan_id, borrower_name, borrowed_at, has_image, ...item }) => ({
      ...item,
      has_image: has_image === 1,
      // 貸出中なら 'lent'、そうでなければ condition の値（available / repair / retired）。
      status: loan_id !== null ? "lent" : item.condition,
      loan_id,
      borrower_name,
      borrowed_at,
    })),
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

// 種類の一覧（重複なし、名前順）。
equipmentRoutes.get("/api/categories", requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT DISTINCT category FROM equipment ORDER BY category",
  ).all<{ category: string }>();
  return c.json(results.map((row) => row.category));
});
