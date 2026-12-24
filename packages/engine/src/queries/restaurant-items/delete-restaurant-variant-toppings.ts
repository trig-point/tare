import type { Database } from "better-sqlite3";

export type DeleteRestaurantVariantToppingsParams = {
  user_id: number;
  item_id: number;
  variant: string;
};

export type DeleteRestaurantVariantToppingsResult = {
  changes: number;
};

export function deleteRestaurantVariantToppings(
  db: Database,
  params: DeleteRestaurantVariantToppingsParams,
): DeleteRestaurantVariantToppingsResult {
  const sql = `
	DELETE FROM restaurant_variant_toppings
	WHERE user_id = ? AND item_id = ? AND variant = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.item_id,
      params.variant,
    ]) as DeleteRestaurantVariantToppingsResult;
}
