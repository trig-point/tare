import type { Database } from "better-sqlite3";

export type CountPayerIntentsParams = {
  user_id: number;
  payer_id: number;
};

export type CountPayerIntentsResult = {
  count: number;
};

export function countPayerIntents(
  db: Database,
  params: CountPayerIntentsParams,
): CountPayerIntentsResult | null {
  const sql = `
	SELECT count(*) AS count FROM plan_order_intents WHERE user_id = ? AND payer_id = ?
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.payer_id]);

  return res ? mapArrayToCountPayerIntentsResult(res) : null;
}

function mapArrayToCountPayerIntentsResult(data: any) {
  const result: CountPayerIntentsResult = {
    count: data[0],
  };
  return result;
}
