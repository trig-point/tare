import type { Database } from "better-sqlite3";

export type SelectPlanWeekSubmitRecordParams = {
  user_id: number;
  id: number;
};

export type SelectPlanWeekSubmitRecordResult = {
  id: number;
  user_id: number;
  start_day: string;
  state: string;
  revision: number;
  submitted_revision: number | null;
  submitted_protein_floor_g: number | null;
  submitted_kcal_ceiling: number | null;
};

export function selectPlanWeekSubmitRecord(
  db: Database,
  params: SelectPlanWeekSubmitRecordParams,
): SelectPlanWeekSubmitRecordResult[] {
  const sql = `
	SELECT id, user_id, start_day, state, revision, submitted_revision, submitted_protein_floor_g, submitted_kcal_ceiling
	FROM plan_weeks WHERE user_id = ? AND id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectPlanWeekSubmitRecordResult(data));
}

function mapArrayToSelectPlanWeekSubmitRecordResult(data: any) {
  const result: SelectPlanWeekSubmitRecordResult = {
    id: data[0],
    user_id: data[1],
    start_day: data[2],
    state: data[3],
    revision: data[4],
    submitted_revision: data[5],
    submitted_protein_floor_g: data[6],
    submitted_kcal_ceiling: data[7],
  };
  return result;
}
