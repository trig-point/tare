import type { Database } from "better-sqlite3";

export type SumDayEstimatesParams = {
  user_id: number;
  payer_id: number;
  day: string;
  except_id: number;
};

export type SumDayEstimatesResult = {
  total: number;
};

export function sumDayEstimates(
  db: Database,
  params: SumDayEstimatesParams,
): SumDayEstimatesResult | null {
  const sql = `
	SELECT coalesce(sum(estimate_cents), 0) AS total
	FROM plan_order_intents
	WHERE user_id = ? AND payer_id = ? AND day = ?
	  AND state NOT IN ('cancelled', 'failed') AND id <> ?
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.payer_id, params.day, params.except_id]);

  return res ? mapArrayToSumDayEstimatesResult(res) : null;
}

function mapArrayToSumDayEstimatesResult(data: any) {
  const result: SumDayEstimatesResult = {
    total: data[0],
  };
  return result;
}
