import type { Database } from "better-sqlite3";

export type InsertOrderCartUnmatchedParams = {
  user_id: number;
  cart_id: number | null;
  position: number | null;
  name: string;
  quantity: string;
  reason: string;
};

export type InsertOrderCartUnmatchedResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertOrderCartUnmatched(
  db: Database,
  params: InsertOrderCartUnmatchedParams,
): InsertOrderCartUnmatchedResult {
  const sql = `
	INSERT INTO plan_order_cart_unmatched (user_id, cart_id, position, name, quantity, reason)
	VALUES (?, ?, ?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.cart_id,
      params.position,
      params.name,
      params.quantity,
      params.reason,
    ]) as InsertOrderCartUnmatchedResult;
}
