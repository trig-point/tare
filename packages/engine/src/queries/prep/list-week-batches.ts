import type { Database } from "better-sqlite3";

export type ListWeekBatchesParams = {
  user_id: number;
  week_start: string;
};

export type ListWeekBatchesResult = {
  id: number;
  recipe_id: number;
  recipe_name: string;
  slot: string;
  prep_day: string;
  scale: number;
  containers: number;
  food_id: number;
  kcal: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  step: string;
  purchase_id: number | null;
  purchase_source: string | null;
  purchase_at: string | null;
};

export function listWeekBatches(
  db: Database,
  params: ListWeekBatchesParams,
): ListWeekBatchesResult[] {
  const sql = `
	SELECT batch.id, batch.recipe_id, batch.recipe_name, batch.slot, batch.prep_day, batch.scale, batch.containers, batch.food_id,
	  food.kcal, food.protein_g, food.carbs_g, food.fat_g, food.fiber_g,
	  CASE WHEN prep.batch_id IS NOT NULL THEN 'cooked'
	       WHEN purchase.id IS NOT NULL THEN 'bought'
	       ELSE 'planned' END AS step,
	  purchase.id AS purchase_id, purchase.source AS purchase_source, purchase.created_at AS purchase_at
	FROM prep_batches batch
	JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
	JOIN foods food ON food.user_id = batch.user_id AND food.id = batch.food_id
	LEFT JOIN prep_batch_preps prep ON prep.user_id = batch.user_id AND prep.batch_id = batch.id
	LEFT JOIN prep_batch_purchases purchase ON purchase.user_id = batch.user_id AND purchase.batch_id = batch.id AND purchase.taken_back_at IS NULL
	WHERE batch.user_id = ? AND week.start_day = ?
	ORDER BY batch.id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.week_start]);

  return rows.map((data) => mapArrayToListWeekBatchesResult(data));
}

function mapArrayToListWeekBatchesResult(data: any) {
  const result: ListWeekBatchesResult = {
    id: data[0],
    recipe_id: data[1],
    recipe_name: data[2],
    slot: data[3],
    prep_day: data[4],
    scale: data[5],
    containers: data[6],
    food_id: data[7],
    kcal: data[8],
    protein_g: data[9],
    carbs_g: data[10],
    fat_g: data[11],
    fiber_g: data[12],
    step: data[13],
    purchase_id: data[14],
    purchase_source: data[15],
    purchase_at: data[16],
  };
  return result;
}
