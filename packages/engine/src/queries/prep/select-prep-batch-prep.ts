import type { Database } from "better-sqlite3";

export type SelectPrepBatchPrepParams = {
  user_id: number;
  batch_id: number;
};

export type SelectPrepBatchPrepResult = {
  batch_id: number;
  prep_day: string;
  spoil_by: string;
  released: string;
};

export function selectPrepBatchPrep(
  db: Database,
  params: SelectPrepBatchPrepParams,
): SelectPrepBatchPrepResult[] {
  const sql = `
	SELECT batch_id, prep_day, spoil_by, released FROM prep_batch_preps
	WHERE user_id = ? AND batch_id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToSelectPrepBatchPrepResult(data));
}

function mapArrayToSelectPrepBatchPrepResult(data: any) {
  const result: SelectPrepBatchPrepResult = {
    batch_id: data[0],
    prep_day: data[1],
    spoil_by: data[2],
    released: data[3],
  };
  return result;
}
