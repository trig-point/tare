import type { Database } from "better-sqlite3";

export type CountPayerDaysParams = {
  user_id: number;
  payer_id: number;
};

export type CountPayerDaysResult = {
  count: number;
};

export function countPayerDays(
  db: Database,
  params: CountPayerDaysParams,
): CountPayerDaysResult | null {
  const sql = `
	SELECT count(*) AS count FROM plan_week_days WHERE user_id = ? AND lunch_payer_id = ?
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.payer_id]);

  return res ? mapArrayToCountPayerDaysResult(res) : null;
}

function mapArrayToCountPayerDaysResult(data: any) {
  const result: CountPayerDaysResult = {
    count: data[0],
  };
  return result;
}
