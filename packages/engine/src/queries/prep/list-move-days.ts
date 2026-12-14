import type { Database } from "better-sqlite3";

export type ListMoveDaysParams = {
  user_id: number;
  first_day: string;
  last_day: string;
  first_open_start: string;
};

export type ListMoveDaysResult = {
  week_id: number;
  day: string;
  free: number;
  budget_use: string;
};

export function listMoveDays(
  db: Database,
  params: ListMoveDaysParams,
): ListMoveDaysResult[] {
  const sql = `
	SELECT day.week_id, day.day, day.free, day.budget_use
	FROM plan_week_days day
	JOIN plan_weeks week ON week.user_id = day.user_id AND week.id = day.week_id
	WHERE day.user_id = ? AND day.day >= ? AND day.day <= ?
	  AND day.free = 0 AND week.start_day >= ?
	ORDER BY day.day
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      params.user_id,
      params.first_day,
      params.last_day,
      params.first_open_start,
    ]);

  return rows.map((data) => mapArrayToListMoveDaysResult(data));
}

function mapArrayToListMoveDaysResult(data: any) {
  const result: ListMoveDaysResult = {
    week_id: data[0],
    day: data[1],
    free: data[2],
    budget_use: data[3],
  };
  return result;
}
