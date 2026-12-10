import type { Database } from "better-sqlite3";

export type UpsertRestaurantItemParams = {
  user_id: number;
  restaurant_id: number;
  source_id: string;
  name: string;
  description: string | null;
  category: string | null;
  now: string;
};

export type UpsertRestaurantItemResult = {
  id: number;
};

export function upsertRestaurantItem(
  db: Database,
  params: UpsertRestaurantItemParams,
): UpsertRestaurantItemResult | null {
  const sql = `
	INSERT INTO restaurant_items (user_id, restaurant_id, source_id, name, description, category, first_seen, last_seen)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT (restaurant_id, source_id) DO UPDATE SET
	  name = excluded.name,
	  description = COALESCE(?, restaurant_items.description),
	  category = COALESCE(?, restaurant_items.category),
	  last_seen = excluded.last_seen,
	  gone_at = NULL
	RETURNING id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.restaurant_id,
      params.source_id,
      params.name,
      params.description,
      params.category,
      params.now,
      params.now,
      params.description,
      params.category,
    ]);

  return res ? mapArrayToUpsertRestaurantItemResult(res) : null;
}

function mapArrayToUpsertRestaurantItemResult(data: any) {
  const result: UpsertRestaurantItemResult = {
    id: data[0],
  };
  return result;
}
