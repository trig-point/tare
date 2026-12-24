import type { Database } from "better-sqlite3";

export type InsertRestaurantVariantToppingParams = {
  user_id: number;
  item_id: number | null;
  variant: string;
  name: string;
  serving: string;
  kcal: number;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  provenance: string;
  source_note: string;
  on_by_default: number;
};

export type InsertRestaurantVariantToppingResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertRestaurantVariantTopping(
  db: Database,
  params: InsertRestaurantVariantToppingParams,
): InsertRestaurantVariantToppingResult {
  const sql = `
	INSERT INTO restaurant_variant_toppings (
	  user_id, item_id, variant, name, serving, kcal, protein_g, carbs_g, fat_g,
	  provenance, source_note, on_by_default
	)
	VALUES (
	  ?, ?, ?, ?, ?, ?, ?, ?, ?,
	  ?, ?, ?
	);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.item_id,
      params.variant,
      params.name,
      params.serving,
      params.kcal,
      params.protein_g,
      params.carbs_g,
      params.fat_g,
      params.provenance,
      params.source_note,
      params.on_by_default,
    ]) as InsertRestaurantVariantToppingResult;
}
