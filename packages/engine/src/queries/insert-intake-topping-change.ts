import type { Database } from "better-sqlite3";

export type InsertIntakeToppingChangeParams = {
  user_id: number | null;
  intake_id: number | null;
  kcal: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  kcal_low: number | null;
  kcal_high: number | null;
  provenance: string;
  source: string;
};

export type InsertIntakeToppingChangeResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertIntakeToppingChange(
  db: Database,
  params: InsertIntakeToppingChangeParams,
): InsertIntakeToppingChangeResult {
  const sql = `
	INSERT INTO intake_topping_changes (user_id, intake_id, kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high, provenance, source)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.intake_id,
      params.kcal,
      params.protein_g,
      params.carbs_g,
      params.fat_g,
      params.fiber_g,
      params.kcal_low,
      params.kcal_high,
      params.provenance,
      params.source,
    ]) as InsertIntakeToppingChangeResult;
}
