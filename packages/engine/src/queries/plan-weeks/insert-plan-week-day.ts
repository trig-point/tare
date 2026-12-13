import type { Database } from "better-sqlite3";

export type InsertPlanWeekDayParams = {
  user_id: number;
  week_id: number | null;
  day: string;
};

export type InsertPlanWeekDayResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertPlanWeekDay(
  db: Database,
  params: InsertPlanWeekDayParams,
): InsertPlanWeekDayResult {
  const sql = `
	INSERT INTO plan_week_days (user_id, week_id, day) VALUES (?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.week_id,
      params.day,
    ]) as InsertPlanWeekDayResult;
}
