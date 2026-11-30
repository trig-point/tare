import type { Database } from "better-sqlite3";

export type ReadOrderParams = {
  user_id: number;
  issuer: string;
  source_order_id: string;
};

export type ReadOrderResult = {
  id: number;
  revision: number;
  placed_at: string | null;
  delivered_at: string | null;
  payload_hash: string;
};

export function readOrder(
  db: Database,
  params: ReadOrderParams,
): ReadOrderResult | null {
  const sql = `
	SELECT id, revision, placed_at, delivered_at, payload_hash FROM grocery_orders
	WHERE user_id = ? AND issuer = ? AND source_order_id = ? LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.issuer, params.source_order_id]);

  return res ? mapArrayToReadOrderResult(res) : null;
}

function mapArrayToReadOrderResult(data: any) {
  const result: ReadOrderResult = {
    id: data[0],
    revision: data[1],
    placed_at: data[2],
    delivered_at: data[3],
    payload_hash: data[4],
  };
  return result;
}
