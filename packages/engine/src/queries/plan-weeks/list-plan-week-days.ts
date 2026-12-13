import type { Database } from "better-sqlite3";

export type ListPlanWeekDaysParams = {
  user_id: number;
  week_id: number;
};

export type ListPlanWeekDaysResult = {
  week_id: number;
  day: string;
  free: number;
  budget_use: string;
};

export function listPlanWeekDays(
  db: Database,
  params: ListPlanWeekDaysParams,
): ListPlanWeekDaysResult[] {
  const sql = `
	SELECT week_id, day, free, budget_use FROM plan_week_days WHERE user_id = ? AND week_id = ? ORDER BY day
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.week_id]);

  return rows.map((data) => mapArrayToListPlanWeekDaysResult(data));
}

function mapArrayToListPlanWeekDaysResult(data: any) {
  const result: ListPlanWeekDaysResult = {
    week_id: data[0],
    day: data[1],
    free: data[2],
    budget_use: data[3],
  };
  return result;
}
