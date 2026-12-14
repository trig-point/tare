import type { Database } from "better-sqlite3";

export type SelectDayTypeChoiceParams = {
  user_id: number;
  day: string;
};

export type SelectDayTypeChoiceResult = {
  day_type_id: number;
};

export function selectDayTypeChoice(
  db: Database,
  params: SelectDayTypeChoiceParams,
): SelectDayTypeChoiceResult | null {
  const sql = `
	SELECT day_type_id FROM day_type_choices WHERE user_id = ? AND day = ?
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.day]);

  return res ? mapArrayToSelectDayTypeChoiceResult(res) : null;
}

function mapArrayToSelectDayTypeChoiceResult(data: any) {
  const result: SelectDayTypeChoiceResult = {
    day_type_id: data[0],
  };
  return result;
}
