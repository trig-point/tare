import type { Database } from "better-sqlite3";

export type InsertEmptyRestaurantVariantParams = {
  user_id: number;
  item_id: number;
};

export type InsertEmptyRestaurantVariantResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertEmptyRestaurantVariant(
  db: Database,
  params: InsertEmptyRestaurantVariantParams,
): InsertEmptyRestaurantVariantResult {
  const sql = `
	INSERT INTO restaurant_item_variants (user_id, item_id, variant)
	SELECT user_id, id, '' FROM restaurant_items WHERE user_id = ? AND id = ? AND gone_at IS NULL
	ON CONFLICT DO NOTHING
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.item_id,
    ]) as InsertEmptyRestaurantVariantResult;
}
