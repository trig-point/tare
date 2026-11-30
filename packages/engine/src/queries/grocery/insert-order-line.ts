import type { Database } from "better-sqlite3";

export type InsertOrderLineParams = {
  order_id: number;
  source_line_id: string;
  name: string;
  issuer_product_id: string;
  barcode: string | null;
  pack_text: string;
  delivered_micros: number;
  purchased_date: string | null;
  state: string;
  now: string;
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
	INSERT INTO grocery_order_lines
	  (order_id, source_line_id, name, issuer_product_id, barcode, pack_text,
	   delivered_micros, purchased_date, state, created_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?,
	        ?, ?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.order_id,
      params.source_line_id,
      params.name,
      params.issuer_product_id,
      params.barcode,
      params.pack_text,
      params.delivered_micros,
      params.purchased_date,
      params.state,
      params.now,
      params.now,
    ]) as InsertOrderLineResult;
}
