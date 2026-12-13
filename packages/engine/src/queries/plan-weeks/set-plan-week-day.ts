import type { Database } from "better-sqlite3";

export type SetPlanWeekDayData = {
  free: number;
  budget_use: string;
};

export type SetPlanWeekDayParams = {
  user_id: number;
  week_id: number;
  day: string;
};

export type SetPlanWeekDayResult = {
  changes: number;
};

export function setPlanWeekDay(
  db: Database,
  data: SetPlanWeekDayData,
  params: SetPlanWeekDayParams,
): SetPlanWeekDayResult {
  const sql = `
	UPDATE plan_week_days SET free = ?, budget_use = ?
	WHERE user_id = ? AND week_id = ? AND day = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.free,
      data.budget_use,
      params.user_id,
      params.week_id,
      params.day,
    ]) as SetPlanWeekDayResult;
}
