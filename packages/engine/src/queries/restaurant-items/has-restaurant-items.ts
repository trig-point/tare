import type { Database } from "better-sqlite3";

export type HasRestaurantItemsParams = {
  user_id: number;
};

export type HasRestaurantItemsResult = {
  present: number;
};

export function hasRestaurantItems(
  db: Database,
  params: HasRestaurantItemsParams,
): HasRestaurantItemsResult | null {
  const sql = `
	SELECT EXISTS (SELECT 1 FROM restaurant_items WHERE user_id = ?) AS present;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id]);

  return res ? mapArrayToHasRestaurantItemsResult(res) : null;
}

function mapArrayToHasRestaurantItemsResult(data: any) {
  const result: HasRestaurantItemsResult = {
    present: data[0],
  };
  return result;
}
