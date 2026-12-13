import type { Database } from "better-sqlite3";

export type SetPlanWeekDayData = {
  free: number;
  budget_use: string;
  lunch_payer_id: number | null;
  lunch_start_minute: number | null;
  lunch_end_minute: number | null;
  lunch_estimate_cents: number | null;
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
	UPDATE plan_week_days
	SET free = ?, budget_use = ?, lunch_payer_id = ?, lunch_start_minute = ?, lunch_end_minute = ?, lunch_estimate_cents = ?
	WHERE user_id = ? AND week_id = ? AND day = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.free,
      data.budget_use,
      data.lunch_payer_id,
      data.lunch_start_minute,
      data.lunch_end_minute,
      data.lunch_estimate_cents,
      params.user_id,
      params.week_id,
      params.day,
    ]) as SetPlanWeekDayResult;
}
