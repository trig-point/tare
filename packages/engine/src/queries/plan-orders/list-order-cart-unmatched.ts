import type { Database } from "better-sqlite3";

export type ListOrderCartUnmatchedParams = {
  user_id: number;
  cart_id: number;
};

export type ListOrderCartUnmatchedResult = {
  name: string;
  quantity: string;
  reason: string;
};

export function listOrderCartUnmatched(
  db: Database,
  params: ListOrderCartUnmatchedParams,
): ListOrderCartUnmatchedResult[] {
  const sql = `
	SELECT name, quantity, reason
	FROM plan_order_cart_unmatched WHERE user_id = ? AND cart_id = ? ORDER BY position
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.cart_id]);

  return rows.map((data) => mapArrayToListOrderCartUnmatchedResult(data));
}

function mapArrayToListOrderCartUnmatchedResult(data: any) {
  const result: ListOrderCartUnmatchedResult = {
    name: data[0],
    quantity: data[1],
    reason: data[2],
  };
  return result;
}
