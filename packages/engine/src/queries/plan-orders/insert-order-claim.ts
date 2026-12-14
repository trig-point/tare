import type { Database } from "better-sqlite3";

export type InsertOrderClaimParams = {
  user_id: number;
  intent_id: number;
  cart_id: number;
  mutation_id: string;
  payer_label: string;
  delivery_label: string;
  tip_percent: number;
  window_end: string;
  claimed_at: string;
};

export type InsertOrderClaimResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertOrderClaim(
  db: Database,
  params: InsertOrderClaimParams,
): InsertOrderClaimResult {
  const sql = `
	INSERT INTO plan_order_claims (user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, tip_percent, window_end, claimed_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.intent_id,
      params.cart_id,
      params.mutation_id,
      params.payer_label,
      params.delivery_label,
      params.tip_percent,
      params.window_end,
      params.claimed_at,
    ]) as InsertOrderClaimResult;
}
