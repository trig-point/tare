import type { Database } from "better-sqlite3";

export type SelectPrepBatchWeekParams = {
  user_id: number;
  id: number;
};

export type SelectPrepBatchWeekResult = {
  id: number;
  week_start: string;
};

export function selectPrepBatchWeek(
  db: Database,
  params: SelectPrepBatchWeekParams,
): SelectPrepBatchWeekResult[] {
  const sql = `
	SELECT batch.id, week.start_day AS week_start
	FROM prep_batches batch JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
	WHERE batch.user_id = ? AND batch.id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectPrepBatchWeekResult(data));
}

function mapArrayToSelectPrepBatchWeekResult(data: any) {
  const result: SelectPrepBatchWeekResult = {
    id: data[0],
    week_start: data[1],
  };
  return result;
}
