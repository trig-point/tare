import type { Database } from "better-sqlite3";

export type SelectPrepBatchParams = {
  user_id: number;
  id: number;
};

export type SelectPrepBatchResult = {
  id: number;
  food_id: number;
  prep_day: string;
};

export function selectPrepBatch(
  db: Database,
  params: SelectPrepBatchParams,
): SelectPrepBatchResult[] {
  const sql = `
	SELECT id, food_id, prep_day FROM prep_batches WHERE user_id = ? AND id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectPrepBatchResult(data));
}

function mapArrayToSelectPrepBatchResult(data: any) {
  const result: SelectPrepBatchResult = {
    id: data[0],
    food_id: data[1],
    prep_day: data[2],
  };
  return result;
}
