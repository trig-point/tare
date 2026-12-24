import type { Database } from "better-sqlite3";

export type InsertOrderCartParams = {
  user_id: number;
  intent_id: number;
  subtotal_cents: number;
  tip_cents: number;
  total_cents: number;
  restaurant_item_id: number | null;
  restaurant_variant: string | null;
  over_limit_reason: string | null;
  distance_miles: number | null;
  weather_extra_cents: number | null;
  created_at: string;
};

export type InsertOrderCartResult = {
  id: number;
};

export function insertOrderCart(
  db: Database,
  params: InsertOrderCartParams,
): InsertOrderCartResult | null {
  const sql = `
	INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, restaurant_item_id, restaurant_variant, over_limit_reason, distance_miles, weather_extra_cents, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	RETURNING id
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.intent_id,
      params.subtotal_cents,
      params.tip_cents,
      params.total_cents,
      params.restaurant_item_id,
      params.restaurant_variant,
      params.over_limit_reason,
      params.distance_miles,
      params.weather_extra_cents,
      params.created_at,
    ]);

  return res ? mapArrayToInsertOrderCartResult(res) : null;
}

function mapArrayToInsertOrderCartResult(data: any) {
  const result: InsertOrderCartResult = {
    id: data[0],
  };
  return result;
}
