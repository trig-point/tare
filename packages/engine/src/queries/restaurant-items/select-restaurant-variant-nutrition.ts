import type { Database } from "better-sqlite3";

export type SelectRestaurantVariantNutritionParams = {
  user_id: number;
  item_id: number;
  variant: string;
};

export type SelectRestaurantVariantNutritionResult = {
  kcal: number | null;
  kcal_low: number | null;
  kcal_high: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  provenance: string | null;
  source_note: string | null;
};

export function selectRestaurantVariantNutrition(
  db: Database,
  params: SelectRestaurantVariantNutritionParams,
): SelectRestaurantVariantNutritionResult | null {
  const sql = `
	SELECT kcal, kcal_low, kcal_high, protein_g, carbs_g, fat_g, fiber_g, provenance, source_note
	FROM restaurant_item_variants
	WHERE user_id = ? AND item_id = ? AND variant = ? LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.item_id, params.variant]);

  return res ? mapArrayToSelectRestaurantVariantNutritionResult(res) : null;
}

function mapArrayToSelectRestaurantVariantNutritionResult(data: any) {
  const result: SelectRestaurantVariantNutritionResult = {
    kcal: data[0],
    kcal_low: data[1],
    kcal_high: data[2],
    protein_g: data[3],
    carbs_g: data[4],
    fat_g: data[5],
    fiber_g: data[6],
    provenance: data[7],
    source_note: data[8],
  };
  return result;
}
