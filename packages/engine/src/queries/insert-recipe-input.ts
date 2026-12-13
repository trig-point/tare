import type { Database } from "better-sqlite3";

export type InsertRecipeInputParams = {
  user_id: number | null;
  recipe_id: number | null;
  position: number | null;
  food_id: number | null;
  source_food_id: number | null;
  grams: number | null;
  servings: number | null;
  note: string | null;
};

export type InsertRecipeInputResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertRecipeInput(
  db: Database,
  params: InsertRecipeInputParams,
): InsertRecipeInputResult {
  const sql = `
	INSERT INTO recipe_inputs (user_id, recipe_id, position, food_id, source_food_id, grams, servings, note)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.recipe_id,
      params.position,
      params.food_id,
      params.source_food_id,
      params.grams,
      params.servings,
      params.note,
    ]) as InsertRecipeInputResult;
}
