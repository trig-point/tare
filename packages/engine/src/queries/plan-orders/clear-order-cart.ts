import type { Database } from "better-sqlite3";

export type ClearOrderCartData = {
  cleared_at: string | null;
};

export type ClearOrderCartParams = {
  user_id: number;
  intent_id: number;
};

export type ClearOrderCartResult = {
  changes: number;
};

export function clearOrderCart(
  db: Database,
  data: ClearOrderCartData,
  params: ClearOrderCartParams,
): ClearOrderCartResult {
  const sql = `
	UPDATE plan_order_carts SET cleared_at = ?
	WHERE user_id = ? AND intent_id = ? AND cleared_at IS NULL
	
	`;
  return db
    .prepare(sql)
    .run([
      data.cleared_at,
      params.user_id,
      params.intent_id,
    ]) as ClearOrderCartResult;
}
