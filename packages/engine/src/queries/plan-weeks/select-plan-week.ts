import type { Database } from "better-sqlite3";

export type SelectPlanWeekParams = {
  user_id: number;
  start_day: string;
};

export type SelectPlanWeekResult = {
  id: number;
  user_id: number;
  start_day: string;
  state: string;
  change_note: string | null;
  revision: number;
  submitted_revision: number | null;
  created_at: string;
};

export function selectPlanWeek(
  db: Database,
  params: SelectPlanWeekParams,
): SelectPlanWeekResult[] {
  const sql = `
	SELECT id, user_id, start_day, state, change_note, revision, submitted_revision, created_at
	FROM plan_weeks WHERE user_id = ? AND start_day = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.start_day]);

  return rows.map((data) => mapArrayToSelectPlanWeekResult(data));
}

function mapArrayToSelectPlanWeekResult(data: any) {
  const result: SelectPlanWeekResult = {
    id: data[0],
    user_id: data[1],
    start_day: data[2],
    state: data[3],
    change_note: data[4],
    revision: data[5],
    submitted_revision: data[6],
    created_at: data[7],
  };
  return result;
}
