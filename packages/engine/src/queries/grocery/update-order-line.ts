import type { Database } from "better-sqlite3";

export type UpdateOrderLineData = {
  name: string;
  issuer_product_id: string;
  barcode: string | null;
  pack_text: string;
  delivered_micros: number;
  purchased_date: string | null;
  state: string;
  now: string;
};

export type UpdateOrderLineParams = {
  id: number;
};

export type UpdateOrderLineResult = {
  changes: number;
};

export function updateOrderLine(
  db: Database,
  data: UpdateOrderLineData,
  params: UpdateOrderLineParams,
): UpdateOrderLineResult {
  const sql = `
	UPDATE grocery_order_lines
	SET name = ?, issuer_product_id = ?, barcode = ?,
	    pack_text = ?, delivered_micros = ?,
	    purchased_date = ?, state = ?, revision = revision + 1, updated_at = ?
	WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.name,
      data.issuer_product_id,
      data.barcode,
      data.pack_text,
      data.delivered_micros,
      data.purchased_date,
      data.state,
      data.now,
      params.id,
    ]) as UpdateOrderLineResult;
}
