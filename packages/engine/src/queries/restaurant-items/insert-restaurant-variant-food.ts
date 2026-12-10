import type { Database } from "better-sqlite3";

export type InsertRestaurantVariantFoodParams = {
  user_id: number;
  item_id: number | null;
  variant: string;
  food_id: number;
};

export type InsertRestaurantVariantFoodResult = {
  food_id: number;
};

export function insertRestaurantVariantFood(
  db: Database,
  params: InsertRestaurantVariantFoodParams,
): InsertRestaurantVariantFoodResult | null {
  const sql = `
	INSERT INTO restaurant_variant_foods (user_id, item_id, variant, food_id)
	VALUES (?, ?, ?, ?)
	RETURNING food_id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.item_id, params.variant, params.food_id]);

  return res ? mapArrayToInsertRestaurantVariantFoodResult(res) : null;
}

function mapArrayToInsertRestaurantVariantFoodResult(data: any) {
  const result: InsertRestaurantVariantFoodResult = {
    food_id: data[0],
  };
  return result;
}
