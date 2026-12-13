import type { Database } from "better-sqlite3";

export type ListPayerLunchDaysParams = {
  user_id: number;
  first_day: string;
};

export type ListPayerLunchDaysResult = {
  day: string;
  lunch_payer_id: number | null;
  lunch_start_minute: number | null;
  lunch_end_minute: number | null;
};

export function listPayerLunchDays(
  db: Database,
  params: ListPayerLunchDaysParams,
): ListPayerLunchDaysResult[] {
  const sql = `
	SELECT day, lunch_payer_id, lunch_start_minute, lunch_end_minute
	FROM plan_week_days
	WHERE user_id = ? AND lunch_payer_id IS NOT NULL AND day >= ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.first_day]);

  return rows.map((data) => mapArrayToListPayerLunchDaysResult(data));
}

function mapArrayToListPayerLunchDaysResult(data: any) {
  const result: ListPayerLunchDaysResult = {
    day: data[0],
    lunch_payer_id: data[1],
    lunch_start_minute: data[2],
    lunch_end_minute: data[3],
  };
  return result;
}
