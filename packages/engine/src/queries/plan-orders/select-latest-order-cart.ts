import type { Database } from "better-sqlite3";

export type SelectLatestOrderCartParams = {
  user_id: number;
  intent_id: number;
};

export type SelectLatestOrderCartResult = {
  id: number;
  intent_id: number;
  subtotal_cents: number;
  tip_cents: number;
  total_cents: number;
  restaurant_item_id: number | null;
  restaurant_variant: string | null;
  over_limit_reason: string | null;
  distance_miles: number | null;
  weather_extra_cents: number | null;
  approved_out_of_pocket_cents: number | null;
  created_at: string;
  cleared_at: string | null;
};

export function selectLatestOrderCart(
  db: Database,
  params: SelectLatestOrderCartParams,
): SelectLatestOrderCartResult | null {
  const sql = `
	SELECT id, intent_id, subtotal_cents, tip_cents, total_cents, restaurant_item_id, restaurant_variant, over_limit_reason, distance_miles, weather_extra_cents, approved_out_of_pocket_cents, created_at, cleared_at
	FROM plan_order_carts WHERE user_id = ? AND intent_id = ? ORDER BY id DESC LIMIT 1
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.intent_id]);

  return res ? mapArrayToSelectLatestOrderCartResult(res) : null;
}

function mapArrayToSelectLatestOrderCartResult(data: any) {
  const result: SelectLatestOrderCartResult = {
    id: data[0],
    intent_id: data[1],
    subtotal_cents: data[2],
    tip_cents: data[3],
    total_cents: data[4],
    restaurant_item_id: data[5],
    restaurant_variant: data[6],
    over_limit_reason: data[7],
    distance_miles: data[8],
    weather_extra_cents: data[9],
    approved_out_of_pocket_cents: data[10],
    created_at: data[11],
    cleared_at: data[12],
  };
  return result;
}
