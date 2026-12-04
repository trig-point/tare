import type { Database } from "better-sqlite3";

export type SelectWaterDaysParams = {
  user_id: number;
  from: string;
  to: string;
};

export type SelectWaterDaysResult = {
  day: string;
};

export function selectWaterDays(
  db: Database,
  params: SelectWaterDaysParams,
): SelectWaterDaysResult[] {
  const sql = `
	SELECT day FROM daily_signals
	WHERE user_id = ? AND metric = 'water' AND day BETWEEN ? AND ?
	GROUP BY day HAVING sum(value) > 0
	ORDER BY day;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.from, params.to]);

  return rows.map((data) => mapArrayToSelectWaterDaysResult(data));
}

function mapArrayToSelectWaterDaysResult(data: any) {
  const result: SelectWaterDaysResult = {
    day: data[0],
  };
  return result;
}
