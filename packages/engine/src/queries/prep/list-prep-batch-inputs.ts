import type { Database } from "better-sqlite3";

export type ListPrepBatchInputsParams = {
  user_id: number;
  batch_id: number;
};

export type ListPrepBatchInputsResult = {
  position: number;
  food_id: number | null;
  source_food_id: number | null;
  grams: number | null;
  servings: number;
  note: string | null;
  food_name: string;
  amount_text: string;
};

export function listPrepBatchInputs(
  db: Database,
  params: ListPrepBatchInputsParams,
): ListPrepBatchInputsResult[] {
  const sql = `
	SELECT position, food_id, source_food_id, grams, servings, note, food_name, amount_text
	FROM prep_batch_inputs WHERE user_id = ? AND batch_id = ? ORDER BY position
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToListPrepBatchInputsResult(data));
}

function mapArrayToListPrepBatchInputsResult(data: any) {
  const result: ListPrepBatchInputsResult = {
    position: data[0],
    food_id: data[1],
    source_food_id: data[2],
    grams: data[3],
    servings: data[4],
    note: data[5],
    food_name: data[6],
    amount_text: data[7],
  };
  return result;
}
