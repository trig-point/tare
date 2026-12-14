import type { Database } from "better-sqlite3";

export type SelectLastFailureParams = {
  user_id: number;
  intent_id: number;
};

export type SelectLastFailureResult = {
  failure_reason: string | null;
};

export function selectLastFailure(
  db: Database,
  params: SelectLastFailureParams,
): SelectLastFailureResult | null {
  const sql = `
	SELECT failure_reason FROM plan_order_claims
	WHERE user_id = ? AND intent_id = ? AND result_kind = 'failed'
	ORDER BY id DESC LIMIT 1
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.intent_id]);

  return res ? mapArrayToSelectLastFailureResult(res) : null;
}

function mapArrayToSelectLastFailureResult(data: any) {
  const result: SelectLastFailureResult = {
    failure_reason: data[0],
  };
  return result;
}
