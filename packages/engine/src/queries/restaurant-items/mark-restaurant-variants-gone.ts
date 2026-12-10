import type { Database } from "better-sqlite3";

export type MarkRestaurantVariantsGoneData = {
  now: string | null;
};

export type MarkRestaurantVariantsGoneParams = {
  user_id: number;
  item_id: number;
  present_variants: any;
};

export type MarkRestaurantVariantsGoneResult = {
  item_id: number;
};

export function markRestaurantVariantsGone(
  db: Database,
  data: MarkRestaurantVariantsGoneData,
  params: MarkRestaurantVariantsGoneParams,
): MarkRestaurantVariantsGoneResult[] {
  const sql = `
	UPDATE restaurant_item_variants SET gone_at = ?
	WHERE user_id = ? AND item_id = ? AND variant <> '' AND gone_at IS NULL
	  AND variant NOT IN (SELECT value FROM json_each(?))
	RETURNING item_id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.user_id, params.item_id, params.present_variants]);

  return rows.map((data) => mapArrayToMarkRestaurantVariantsGoneResult(data));
}

function mapArrayToMarkRestaurantVariantsGoneResult(data: any) {
  const result: MarkRestaurantVariantsGoneResult = {
    item_id: data[0],
  };
  return result;
}
