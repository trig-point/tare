import type { Database } from "better-sqlite3";

export type SelectPrepBatchByFoodParams = {
  user_id: number;
  food_id: number;
};

export type SelectPrepBatchByFoodResult = {
  id: number;
};

export function selectPrepBatchByFood(
  db: Database,
  params: SelectPrepBatchByFoodParams,
): SelectPrepBatchByFoodResult | null {
  const sql = `
	SELECT id FROM prep_batches WHERE user_id = ? AND food_id = ? LIMIT 1
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.food_id]);

  return res ? mapArrayToSelectPrepBatchByFoodResult(res) : null;
}

function mapArrayToSelectPrepBatchByFoodResult(data: any) {
  const result: SelectPrepBatchByFoodResult = {
    id: data[0],
  };
  return result;
}
