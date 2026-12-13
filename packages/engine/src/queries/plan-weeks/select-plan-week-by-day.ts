import type { Database } from "better-sqlite3";

export type SelectPlanWeekByDayParams = {
  user_id: number;
  day: string;
};

export type SelectPlanWeekByDayResult = {
  id: number;
  user_id: number;
  start_day: string;
  state: string;
  change_note: string | null;
  revision: number;
  created_at: string;
};

export function selectPlanWeekByDay(
  db: Database,
  params: SelectPlanWeekByDayParams,
): SelectPlanWeekByDayResult[] {
  const sql = `
	SELECT week.id, week.user_id, week.start_day, week.state, week.change_note, week.revision, week.created_at
	FROM plan_weeks week JOIN plan_week_days day ON day.user_id = week.user_id AND day.week_id = week.id
	WHERE day.user_id = ? AND day.day = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToSelectPlanWeekByDayResult(data));
}

function mapArrayToSelectPlanWeekByDayResult(data: any) {
  const result: SelectPlanWeekByDayResult = {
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
