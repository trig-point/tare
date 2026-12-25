import type { Database } from "better-sqlite3";

export type SelectBottleWaterParams = {
  user_id: number;
  from: string;
  to: string;
};

export type SelectBottleWaterResult = {
  day: string;
  value: number;
};

export function selectBottleWater(
  db: Database,
  params: SelectBottleWaterParams,
): SelectBottleWaterResult[] {
  const sql = `
	SELECT day, value FROM daily_signals
	WHERE user_id = ? AND metric = 'water' AND source = 'waterh'
	  AND day BETWEEN ? AND ?;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.from, params.to]);

  return rows.map((data) => mapArrayToSelectBottleWaterResult(data));
}

function mapArrayToSelectBottleWaterResult(data: any) {
  const result: SelectBottleWaterResult = {
    day: data[0],
    value: data[1],
  };
  return result;
}
