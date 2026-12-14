import type { Database } from "better-sqlite3";

export type SetCartAllowanceData = {
  approved_out_of_pocket_cents: number | null;
};

export type SetCartAllowanceParams = {
  user_id: number;
  intent_id: number;
  id: number;
};

export type SetCartAllowanceResult = {
  changes: number;
};

export function setCartAllowance(
  db: Database,
  data: SetCartAllowanceData,
  params: SetCartAllowanceParams,
): SetCartAllowanceResult {
  const sql = `
	UPDATE plan_order_carts SET approved_out_of_pocket_cents = ?
	WHERE user_id = ? AND intent_id = ? AND id = ? AND cleared_at IS NULL
	
	`;
  return db
    .prepare(sql)
    .run([
      data.approved_out_of_pocket_cents,
      params.user_id,
      params.intent_id,
      params.id,
    ]) as SetCartAllowanceResult;
}
