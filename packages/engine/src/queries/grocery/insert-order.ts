import type { Database } from "better-sqlite3";

export type InsertOrderParams = {
  user_id: number;
  issuer: string;
  source_order_id: string;
  placed_at: string | null;
  delivered_at: string | null;
  payload_hash: string;
  now: string;
};

export type InsertOrderResult = {
  id: number;
  revision: number;
};

export function insertOrder(
  db: Database,
  params: InsertOrderParams,
): InsertOrderResult | null {
  const sql = `
	INSERT INTO grocery_orders
	  (user_id, issuer, source_order_id, placed_at, delivered_at, payload_hash, created_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	RETURNING id, revision;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.issuer,
      params.source_order_id,
      params.placed_at,
      params.delivered_at,
      params.payload_hash,
      params.now,
      params.now,
    ]);

  return res ? mapArrayToInsertOrderResult(res) : null;
}

function mapArrayToInsertOrderResult(data: any) {
  const result: InsertOrderResult = {
    id: data[0],
    revision: data[1],
  };
  return result;
}
