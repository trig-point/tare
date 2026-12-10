import type { Database } from "better-sqlite3";

export type MarkRestaurantItemsGoneData = {
  now: string | null;
};

export type MarkRestaurantItemsGoneParams = {
  user_id: number;
  restaurant_id: number;
  present_source_ids: any;
};

export type MarkRestaurantItemsGoneResult = {
  id: number;
};

export function markRestaurantItemsGone(
  db: Database,
  data: MarkRestaurantItemsGoneData,
  params: MarkRestaurantItemsGoneParams,
): MarkRestaurantItemsGoneResult[] {
  const sql = `
	UPDATE restaurant_items SET gone_at = ?
	WHERE user_id = ? AND restaurant_id = ? AND gone_at IS NULL
	  AND source_id NOT IN (SELECT value FROM json_each(?))
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      data.now,
      params.user_id,
      params.restaurant_id,
      params.present_source_ids,
    ]);

  return rows.map((data) => mapArrayToMarkRestaurantItemsGoneResult(data));
}

function mapArrayToMarkRestaurantItemsGoneResult(data: any) {
  const result: MarkRestaurantItemsGoneResult = {
    id: data[0],
  };
  return result;
}
