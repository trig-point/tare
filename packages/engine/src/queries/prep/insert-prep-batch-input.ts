import type { Database } from "better-sqlite3";

export type InsertPrepBatchInputParams = {
  user_id: number | null;
  batch_id: number | null;
  position: number | null;
  food_id: number | null;
  source_food_id: number | null;
  grams: number | null;
  servings: number;
  note: string | null;
  food_name: string;
  amount_text: string;
};

export type InsertPrepBatchInputResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertPrepBatchInput(
  db: Database,
  params: InsertPrepBatchInputParams,
): InsertPrepBatchInputResult {
  const sql = `
	INSERT INTO prep_batch_inputs (user_id, batch_id, position, food_id, source_food_id, grams, servings, note, food_name, amount_text)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.batch_id,
      params.position,
      params.food_id,
      params.source_food_id,
      params.grams,
      params.servings,
      params.note,
      params.food_name,
      params.amount_text,
    ]) as InsertPrepBatchInputResult;
}
