import type { Database } from "better-sqlite3";

export type SelectRestaurantFoodVariantParams = {
  user_id: number;
  food_id: number;
};

export type SelectRestaurantFoodVariantResult = {
  item_id: number;
  variant: string;
};

export function selectRestaurantFoodVariant(
  db: Database,
  params: SelectRestaurantFoodVariantParams,
): SelectRestaurantFoodVariantResult | null {
  const sql = `
	SELECT item_id, variant FROM restaurant_variant_foods
	WHERE user_id = ? AND food_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.food_id]);

  return res ? mapArrayToSelectRestaurantFoodVariantResult(res) : null;
}

function mapArrayToSelectRestaurantFoodVariantResult(data: any) {
  const result: SelectRestaurantFoodVariantResult = {
    item_id: data[0],
    variant: data[1],
  };
  return result;
}
