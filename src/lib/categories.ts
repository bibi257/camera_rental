// 種類（カテゴリ）の台帳 categories（migrations/0005_categories.sql）を扱う共通処理。

// 削除したときに機材を移す先。台帳から消せず、名前も変えない。
export const FALLBACK_CATEGORY = "その他";

// 種類の名前が台帳になければ、末尾（並び順の最後）に追加する文。すでにあれば何もしない。
// batch に入れられるように文のまま返す。
export function ensureCategoryStatement(db: D1Database, name: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO categories (name, sort_order)
       VALUES (?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories))`,
    )
    .bind(name);
}

export async function ensureCategory(db: D1Database, name: string): Promise<void> {
  await ensureCategoryStatement(db, name).run();
}

// 種類の一覧。台帳の sort_order 順。台帳にない種類が機材に残っていれば、末尾に名前順で足す。
export async function listCategories(db: D1Database): Promise<string[]> {
  const [ledger, orphans] = await db.batch<{ name: string }>([
    db.prepare("SELECT name FROM categories ORDER BY sort_order, name"),
    db.prepare(
      `SELECT DISTINCT category AS name FROM equipment
       WHERE category NOT IN (SELECT name FROM categories)
       ORDER BY category`,
    ),
  ]);
  return [
    ...(ledger.results as { name: string }[]),
    ...(orphans.results as { name: string }[]),
  ].map((row) => row.name);
}
