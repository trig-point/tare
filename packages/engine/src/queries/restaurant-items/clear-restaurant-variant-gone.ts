import type { Database } from "better-sqlite3";

export type ClearRestaurantVariantGoneParams = {
  user_id: number;
  item_id: number;
  variant: string;
};

export type ClearRestaurantVariantGoneResult = {
  changes: number;
};

export function clearRestaurantVariantGone(
  db: Database,
  params: ClearRestaurantVariantGoneParams,
): ClearRestaurantVariantGoneResult {
  const sql = `
	UPDATE restaurant_item_variants SET gone_at = NULL
	WHERE user_id = ? AND item_id = ? AND variant = ? AND gone_at IS NOT NULL;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.item_id,
      params.variant,
    ]) as ClearRestaurantVariantGoneResult;
}
