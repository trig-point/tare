import type { Database } from "better-sqlite3";

export type SelectOrderCartParams = {
  user_id: number;
  id: number;
};

export type SelectOrderCartResult = {
  id: number;
  subtotal_cents: number;
  tip_cents: number;
  total_cents: number;
  restaurant_item_id: number | null;
  restaurant_variant: string | null;
  over_limit_reason: string | null;
  distance_miles: number | null;
  weather_extra_cents: number | null;
  approved_out_of_pocket_cents: number | null;
  cleared_at: string | null;
};

export function selectOrderCart(
  db: Database,
  params: SelectOrderCartParams,
): SelectOrderCartResult[] {
  const sql = `
	SELECT id, subtotal_cents, tip_cents, total_cents, restaurant_item_id, restaurant_variant, over_limit_reason, distance_miles, weather_extra_cents, approved_out_of_pocket_cents, cleared_at
	FROM plan_order_carts WHERE user_id = ? AND id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectOrderCartResult(data));
}

function mapArrayToSelectOrderCartResult(data: any) {
  const result: SelectOrderCartResult = {
    id: data[0],
    subtotal_cents: data[1],
    tip_cents: data[2],
    total_cents: data[3],
    restaurant_item_id: data[4],
    restaurant_variant: data[5],
    over_limit_reason: data[6],
    distance_miles: data[7],
    weather_extra_cents: data[8],
    approved_out_of_pocket_cents: data[9],
    cleared_at: data[10],
  };
  return result;
}
