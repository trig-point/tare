import type { Database } from "better-sqlite3";

export type SaveHolidayParams = {
  user_id: number | null;
  day: string;
  holiday_kcal: number | null;
  holiday_client_id: string | null;
  holiday_added_kcal: number | null;
};

export type SaveHolidayResult = {
  changes: number;
  lastInsertRowid: number;
};

export function saveHoliday(
  db: Database,
  params: SaveHolidayParams,
): SaveHolidayResult {
  const sql = `
	INSERT INTO days (user_id, day, holiday_kcal, holiday_client_id, holiday_added_kcal)
	VALUES (?, ?, ?, ?, ?)
	ON CONFLICT (user_id, day) DO UPDATE SET
	    holiday_kcal = ?,
	    holiday_client_id = ?,
	    holiday_added_kcal = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.day,
      params.holiday_kcal,
      params.holiday_client_id,
      params.holiday_added_kcal,
      params.holiday_kcal,
      params.holiday_client_id,
      params.holiday_added_kcal,
    ]) as SaveHolidayResult;
}
