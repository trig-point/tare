import type { Database } from "better-sqlite3";

export type SelectRestaurantVariantFoodParams = {
  user_id: number;
  item_id: number;
  variant: string;
};

export type SelectRestaurantVariantFoodResult = {
  food_id: number;
};

export function selectRestaurantVariantFood(
  db: Database,
  params: SelectRestaurantVariantFoodParams,
): SelectRestaurantVariantFoodResult | null {
  const sql = `
	SELECT food_id FROM restaurant_variant_foods
	WHERE user_id = ? AND item_id = ? AND variant = ? LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.item_id, params.variant]);

  return res ? mapArrayToSelectRestaurantVariantFoodResult(res) : null;
}

function mapArrayToSelectRestaurantVariantFoodResult(data: any) {
  const result: SelectRestaurantVariantFoodResult = {
    food_id: data[0],
  };
  return result;
}
