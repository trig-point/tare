import type { Database } from "better-sqlite3";

export type SelectHolidayDaysParams = {
  user_id: number;
  from: string;
  to: string;
};

export type SelectHolidayDaysResult = {
  day: string;
};

export function selectHolidayDays(
  db: Database,
  params: SelectHolidayDaysParams,
): SelectHolidayDaysResult[] {
  const sql = `
	SELECT day FROM days
	WHERE user_id = ? AND holiday_kcal IS NOT NULL AND day BETWEEN ? AND ?
	ORDER BY day;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.from, params.to]);

  return rows.map((data) => mapArrayToSelectHolidayDaysResult(data));
}

function mapArrayToSelectHolidayDaysResult(data: any) {
  const result: SelectHolidayDaysResult = {
    day: data[0],
  };
  return result;
}
