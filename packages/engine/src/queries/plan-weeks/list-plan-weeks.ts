import type { Database } from "better-sqlite3";

export type ListPlanWeeksParams = {
  user_id: number;
  first_open_start: string;
};

export type ListPlanWeeksResult = {
  id: number;
  user_id: number;
  start_day: string;
  state: string;
  change_note: string | null;
  revision: number;
  created_at: string;
};

export function listPlanWeeks(
  db: Database,
  params: ListPlanWeeksParams,
): ListPlanWeeksResult[] {
  const sql = `
	SELECT id, user_id, start_day, state, change_note, revision, created_at
	FROM plan_weeks WHERE user_id = ? AND start_day >= ? ORDER BY start_day
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.first_open_start]);

  return rows.map((data) => mapArrayToListPlanWeeksResult(data));
}

function mapArrayToListPlanWeeksResult(data: any) {
  const result: ListPlanWeeksResult = {
    id: data[0],
    user_id: data[1],
    start_day: data[2],
    state: data[3],
    change_note: data[4],
    revision: data[5],
    created_at: data[6],
  };
  return result;
}
