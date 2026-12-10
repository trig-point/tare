import type { Database } from "better-sqlite3";

export type UpsertRestaurantDistanceParams = {
  user_id: number;
  restaurant_id: number | null;
  place: string;
  miles: number;
};

export type UpsertRestaurantDistanceResult = {
  changes: number;
  lastInsertRowid: number;
};

export function upsertRestaurantDistance(
  db: Database,
  params: UpsertRestaurantDistanceParams,
): UpsertRestaurantDistanceResult {
  const sql = `
	INSERT INTO restaurant_distances (user_id, restaurant_id, place, miles)
	VALUES (?, ?, ?, ?)
	ON CONFLICT (restaurant_id, place) DO UPDATE SET miles = excluded.miles;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.restaurant_id,
      params.place,
      params.miles,
    ]) as UpsertRestaurantDistanceResult;
}
