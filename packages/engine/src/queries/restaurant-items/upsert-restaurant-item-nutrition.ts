import type { Database } from "better-sqlite3";

export type UpsertRestaurantItemNutritionParams = {
  user_id: number;
  item_id: number | null;
  variant: string;
  kcal: number | null;
  kcal_low: number | null;
  kcal_high: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  provenance: string | null;
  source_note: string | null;
  now: string | null;
};

export type UpsertRestaurantItemNutritionResult = {
  item_id: number;
};

export function upsertRestaurantItemNutrition(
  db: Database,
  params: UpsertRestaurantItemNutritionParams,
): UpsertRestaurantItemNutritionResult | null {
  const sql = `
	INSERT INTO restaurant_item_variants (
	  user_id, item_id, variant, kcal, kcal_low, kcal_high, protein_g, carbs_g, fat_g, fiber_g,
	  provenance, source_note, nutrition_updated_at
	)
	VALUES (
	  ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
	  ?, ?, ?
	)
	ON CONFLICT (item_id, variant) DO UPDATE SET
	  kcal = excluded.kcal,
	  kcal_low = excluded.kcal_low,
	  kcal_high = excluded.kcal_high,
	  protein_g = excluded.protein_g,
	  carbs_g = excluded.carbs_g,
	  fat_g = excluded.fat_g,
	  fiber_g = excluded.fiber_g,
	  provenance = excluded.provenance,
	  source_note = excluded.source_note,
	  nutrition_updated_at = excluded.nutrition_updated_at
	WHERE (CASE excluded.provenance WHEN 'measured' THEN 3 WHEN 'published' THEN 2 ELSE 1 END)
	  >= (CASE restaurant_item_variants.provenance WHEN 'measured' THEN 3 WHEN 'published' THEN 2 WHEN 'estimated' THEN 1 ELSE 0 END)
	RETURNING item_id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.item_id,
      params.variant,
      params.kcal,
      params.kcal_low,
      params.kcal_high,
      params.protein_g,
      params.carbs_g,
      params.fat_g,
      params.fiber_g,
      params.provenance,
      params.source_note,
      params.now,
    ]);

  return res ? mapArrayToUpsertRestaurantItemNutritionResult(res) : null;
}

function mapArrayToUpsertRestaurantItemNutritionResult(data: any) {
  const result: UpsertRestaurantItemNutritionResult = {
    item_id: data[0],
  };
  return result;
}
