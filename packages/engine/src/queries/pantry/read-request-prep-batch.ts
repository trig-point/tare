import type { Database } from "better-sqlite3";

export type ReadRequestPrepBatchParams = {
  user_id: number;
  request_id: string;
};

export type ReadRequestPrepBatchResult = {
  batch_id: number;
  position: number;
  recipe_name: string;
  food_name: string;
};

export function readRequestPrepBatch(
  db: Database,
  params: ReadRequestPrepBatchParams,
): ReadRequestPrepBatchResult[] {
  const sql = `
	SELECT outcome.batch_id, outcome.position, batch.recipe_name, input.food_name
	FROM prep_input_outcomes outcome
	JOIN prep_batches batch ON batch.user_id = outcome.user_id AND batch.id = outcome.batch_id
	JOIN prep_batch_inputs input ON input.user_id = outcome.user_id AND input.batch_id = outcome.batch_id AND input.position = outcome.position
	WHERE outcome.user_id = ? AND outcome.request_id = ?;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.request_id]);

  return rows.map((data) => mapArrayToReadRequestPrepBatchResult(data));
}

function mapArrayToReadRequestPrepBatchResult(data: any) {
  const result: ReadRequestPrepBatchResult = {
    batch_id: data[0],
    position: data[1],
    recipe_name: data[2],
    food_name: data[3],
  };
  return result;
}
