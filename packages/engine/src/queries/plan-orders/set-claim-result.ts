import type { Database } from "better-sqlite3";

export type SetClaimResultData = {
  result_kind: string | null;
  result_total_cents: number | null;
  result_out_of_pocket_cents: number | null;
  overage_cents: number | null;
  external_order_id: string | null;
  failure_reason: string | null;
  result_at: string | null;
};

export type SetClaimResultParams = {
  user_id: number;
  id: number;
};

export type SetClaimResultResult = {
  changes: number;
};

export function setClaimResult(
  db: Database,
  data: SetClaimResultData,
  params: SetClaimResultParams,
): SetClaimResultResult {
  const sql = `
	UPDATE plan_order_claims
	SET result_kind = ?, result_total_cents = ?,
	  result_out_of_pocket_cents = ?, overage_cents = ?,
	  external_order_id = ?, failure_reason = ?, result_at = ?
	WHERE user_id = ? AND id = ? AND result_kind IS NULL
	
	`;
  return db
    .prepare(sql)
    .run([
      data.result_kind,
      data.result_total_cents,
      data.result_out_of_pocket_cents,
      data.overage_cents,
      data.external_order_id,
      data.failure_reason,
      data.result_at,
      params.user_id,
      params.id,
    ]) as SetClaimResultResult;
}
