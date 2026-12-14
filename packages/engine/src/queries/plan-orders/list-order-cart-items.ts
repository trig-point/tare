import type { Database } from "better-sqlite3";

export type ListOrderCartItemsParams = {
  user_id: number;
  cart_id: number;
};

export type ListOrderCartItemsResult = {
  position: number;
  name: string;
  quantity: string;
  price_cents: number;
};

export function listOrderCartItems(
  db: Database,
  params: ListOrderCartItemsParams,
): ListOrderCartItemsResult[] {
  const sql = `
	SELECT position, name, quantity, price_cents
	FROM plan_order_cart_items WHERE user_id = ? AND cart_id = ? ORDER BY position
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.cart_id]);

  return rows.map((data) => mapArrayToListOrderCartItemsResult(data));
}

function mapArrayToListOrderCartItemsResult(data: any) {
  const result: ListOrderCartItemsResult = {
    position: data[0],
    name: data[1],
    quantity: data[2],
    price_cents: data[3],
  };
  return result;
}
