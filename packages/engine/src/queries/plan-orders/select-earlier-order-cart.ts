import type { Database } from "better-sqlite3";

export type SelectEarlierOrderCartParams = {
  user_id: number;
  intent_id: number;
  id: number;
};

export type SelectEarlierOrderCartResult = {
  id: number;
  restaurant_item_id: number | null;
  restaurant_variant: string | null;
};

export function selectEarlierOrderCart(
  db: Database,
  params: SelectEarlierOrderCartParams,
): SelectEarlierOrderCartResult | null {
  const sql = `
	SELECT id, restaurant_item_id, restaurant_variant
	FROM plan_order_carts
	WHERE user_id = ? AND intent_id = ? AND id < ?
	ORDER BY id DESC LIMIT 1
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.intent_id, params.id]);

  return res ? mapArrayToSelectEarlierOrderCartResult(res) : null;
}

function mapArrayToSelectEarlierOrderCartResult(data: any) {
  const result: SelectEarlierOrderCartResult = {
    id: data[0],
    restaurant_item_id: data[1],
    restaurant_variant: data[2],
  };
  return result;
}
