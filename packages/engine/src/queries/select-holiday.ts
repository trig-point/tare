import type { Database } from "better-sqlite3";

export type SelectHolidayParams = {
  user_id: number;
  day: string;
};

export type SelectHolidayResult = {
  holiday_kcal: number | null;
  holiday_client_id: string | null;
  holiday_added_kcal: number | null;
};

export function selectHoliday(
  db: Database,
  params: SelectHolidayParams,
): SelectHolidayResult | null {
  const sql = `
	SELECT holiday_kcal, holiday_client_id, holiday_added_kcal FROM days WHERE user_id = ? AND day = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.day]);

  return res ? mapArrayToSelectHolidayResult(res) : null;
}

function mapArrayToSelectHolidayResult(data: any) {
  const result: SelectHolidayResult = {
    holiday_kcal: data[0],
    holiday_client_id: data[1],
    holiday_added_kcal: data[2],
  };
  return result;
}
