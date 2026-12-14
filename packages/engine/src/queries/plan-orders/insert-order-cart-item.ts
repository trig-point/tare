import type { Database } from "better-sqlite3";

export type InsertOrderCartItemParams = {
  user_id: number;
  cart_id: number | null;
  position: number | null;
  name: string;
  quantity: string;
  price_cents: number;
};

export type InsertOrderCartItemResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertOrderCartItem(
  db: Database,
  params: InsertOrderCartItemParams,
): InsertOrderCartItemResult {
  const sql = `
	INSERT INTO plan_order_cart_items (user_id, cart_id, position, name, quantity, price_cents)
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
      params.price_cents,
    ]) as InsertOrderCartItemResult;
}
