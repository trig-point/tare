import type { Database } from "better-sqlite3";

export type UpsertRestaurantParams = {
  user_id: number;
  source: string;
  source_id: string;
  name: string;
};

export type UpsertRestaurantResult = {
  id: number;
};

export function upsertRestaurant(
  db: Database,
  params: UpsertRestaurantParams,
): UpsertRestaurantResult | null {
  const sql = `
	INSERT INTO restaurants (user_id, source, source_id, name)
	VALUES (?, ?, ?, ?)
	ON CONFLICT (user_id, source, source_id) DO UPDATE SET name = excluded.name
	RETURNING id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.source, params.source_id, params.name]);

  return res ? mapArrayToUpsertRestaurantResult(res) : null;
}

function mapArrayToUpsertRestaurantResult(data: any) {
  const result: UpsertRestaurantResult = {
    id: data[0],
  };
  return result;
}
