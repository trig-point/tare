import type { Database } from "better-sqlite3";

export type InsertOrderLineParams = {
  user_id: number;
  intent_id: number | null;
  position: number | null;
  name: string;
  quantity: string;
  estimate_cents: number;
  freshness: string;
  keep_days: number | null;
  freeze_on_arrival: number;
};

export type InsertOrderLineResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertOrderLine(
  db: Database,
  params: InsertOrderLineParams,
): InsertOrderLineResult {
  const sql = `
	INSERT INTO plan_order_lines (user_id, intent_id, position, name, quantity, estimate_cents, freshness, keep_days, freeze_on_arrival)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.intent_id,
      params.position,
      params.name,
      params.quantity,
      params.estimate_cents,
      params.freshness,
      params.keep_days,
      params.freeze_on_arrival,
    ]) as InsertOrderLineResult;
}
