import type { Database } from "better-sqlite3";

export type InsertPrepBatchParams = {
  user_id: number;
  week_id: number;
  recipe_id: number;
  recipe_revision: number;
  recipe_name: string;
  slot: string;
  scale: number;
  containers: number;
  food_id: number;
  prep_day: string;
  week_revision: number;
  mutation_id: string;
  request_hash: string;
  created_at: string;
};

export type InsertPrepBatchResult = {
  id: number;
};

export function insertPrepBatch(
  db: Database,
  params: InsertPrepBatchParams,
): InsertPrepBatchResult | null {
  const sql = `
	INSERT INTO prep_batches (user_id, week_id, recipe_id, recipe_revision, recipe_name, slot, scale, containers, food_id, prep_day, week_revision, mutation_id, request_hash, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	RETURNING id
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.week_id,
      params.recipe_id,
      params.recipe_revision,
      params.recipe_name,
      params.slot,
      params.scale,
      params.containers,
      params.food_id,
      params.prep_day,
      params.week_revision,
      params.mutation_id,
      params.request_hash,
      params.created_at,
    ]);

  return res ? mapArrayToInsertPrepBatchResult(res) : null;
}

function mapArrayToInsertPrepBatchResult(data: any) {
  const result: InsertPrepBatchResult = {
    id: data[0],
  };
  return result;
}
