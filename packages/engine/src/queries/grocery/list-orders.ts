import type { Database } from "better-sqlite3";

export type ListOrdersParams = {
  user_id: number;
};

export type ListOrdersResult = {
  issuer: string;
  source_order_id: string;
  placed_at: string | null;
  delivered_at: string | null;
};

export function listOrders(
  db: Database,
  params: ListOrdersParams,
): ListOrdersResult[] {
  const sql = `
	SELECT issuer, source_order_id, placed_at, delivered_at
	FROM grocery_orders
	WHERE user_id = ?
	ORDER BY coalesce(delivered_at, placed_at, created_at) DESC, id DESC;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListOrdersResult(data));
}

function mapArrayToListOrdersResult(data: any) {
  const result: ListOrdersResult = {
    issuer: data[0],
    source_order_id: data[1],
    placed_at: data[2],
    delivered_at: data[3],
  };
  return result;
}
