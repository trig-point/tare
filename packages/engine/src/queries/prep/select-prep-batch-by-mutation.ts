import type { Database } from "better-sqlite3";

export type SelectPrepBatchByMutationParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectPrepBatchByMutationResult = {
  id: number;
  recipe_id: number;
  recipe_revision: number;
  recipe_name: string;
  slot: string;
  scale: number;
  containers: number;
  food_id: number;
  prep_day: string;
  week_revision: number;
  request_hash: string;
  week_start: string;
};

export function selectPrepBatchByMutation(
  db: Database,
  params: SelectPrepBatchByMutationParams,
): SelectPrepBatchByMutationResult[] {
  const sql = `
	SELECT batch.id, batch.recipe_id, batch.recipe_revision, batch.recipe_name, batch.slot, batch.scale, batch.containers,
	  batch.food_id, batch.prep_day, batch.week_revision, batch.request_hash, week.start_day AS week_start
	FROM prep_batches batch JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
	WHERE batch.user_id = ? AND batch.mutation_id = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) => mapArrayToSelectPrepBatchByMutationResult(data));
}

function mapArrayToSelectPrepBatchByMutationResult(data: any) {
  const result: SelectPrepBatchByMutationResult = {
    id: data[0],
    recipe_id: data[1],
    recipe_revision: data[2],
    recipe_name: data[3],
    slot: data[4],
    scale: data[5],
    containers: data[6],
    food_id: data[7],
    prep_day: data[8],
    week_revision: data[9],
    request_hash: data[10],
    week_start: data[11],
  };
  return result;
}
