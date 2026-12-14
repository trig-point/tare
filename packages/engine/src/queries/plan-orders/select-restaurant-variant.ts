import type { Database } from "better-sqlite3";

export type SelectRestaurantVariantParams = {
  user_id: number;
  item_id: number;
  variant: string;
};

export type SelectRestaurantVariantResult = {
  item_id: number;
};

export function selectRestaurantVariant(
  db: Database,
  params: SelectRestaurantVariantParams,
): SelectRestaurantVariantResult[] {
  const sql = `
	SELECT item_id FROM restaurant_item_variants
	WHERE user_id = ? AND item_id = ? AND variant = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.item_id, params.variant]);

  return rows.map((data) => mapArrayToSelectRestaurantVariantResult(data));
}

function mapArrayToSelectRestaurantVariantResult(data: any) {
  const result: SelectRestaurantVariantResult = {
    item_id: data[0],
  };
  return result;
}
