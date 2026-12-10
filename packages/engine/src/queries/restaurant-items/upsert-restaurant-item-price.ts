import type { Database } from "better-sqlite3";

export type UpsertRestaurantItemPriceParams = {
  user_id: number;
  item_id: number | null;
  variant: string;
  price_cents: number | null;
};

export type UpsertRestaurantItemPriceResult = {
  changes: number;
  lastInsertRowid: number;
};

export function upsertRestaurantItemPrice(
  db: Database,
  params: UpsertRestaurantItemPriceParams,
): UpsertRestaurantItemPriceResult {
  const sql = `
	INSERT INTO restaurant_item_variants (user_id, item_id, variant, price_cents)
	VALUES (?, ?, ?, ?)
	ON CONFLICT (item_id, variant) DO UPDATE SET price_cents = excluded.price_cents;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.item_id,
      params.variant,
      params.price_cents,
    ]) as UpsertRestaurantItemPriceResult;
}
