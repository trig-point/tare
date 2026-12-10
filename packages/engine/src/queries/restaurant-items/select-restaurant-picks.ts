import type { Database } from "better-sqlite3";

export type SelectRestaurantPicksParams = {
  user_id: number;
  place: string | null;
  max_miles: number | null;
  min_protein_g: number | null;
  max_kcal: number | null;
  pattern: string | null;
};

export type SelectRestaurantPicksResult = {
  restaurant_name: string;
  item_id: number;
  item_name: string;
  variant: string | null;
  price_cents: number | null;
  base_price_cents: number | null;
  kcal: number | null;
  protein_g: number | null;
  provenance: string | null;
  source_note: string | null;
  restaurant_id: number;
};

export function selectRestaurantPicks(
  db: Database,
  params: SelectRestaurantPicksParams,
): SelectRestaurantPicksResult[] {
  const sql = `
	SELECT
	  restaurant.name AS restaurant_name,
	  item.id AS item_id,
	  item.name AS item_name,
	  variant.variant,
	  variant.price_cents,
	  (SELECT base.price_cents FROM restaurant_item_variants base
	    WHERE base.item_id = item.id AND base.variant = '' AND base.gone_at IS NULL) AS base_price_cents,
	  variant.kcal,
	  variant.protein_g,
	  variant.provenance,
	  variant.source_note,
	  restaurant.id AS restaurant_id
	FROM restaurant_items item
	JOIN restaurants restaurant ON restaurant.id = item.restaurant_id AND restaurant.user_id = item.user_id
	LEFT JOIN restaurant_item_variants variant
	  ON variant.item_id = item.id AND variant.user_id = item.user_id AND variant.gone_at IS NULL
	WHERE item.user_id = ? AND item.gone_at IS NULL
	  AND (? IS NULL OR EXISTS (
	    SELECT 1 FROM restaurant_distances near
	    WHERE near.restaurant_id = restaurant.id AND near.user_id = ? AND near.place = ?
	      AND (? IS NULL OR near.miles <= ?)))
	  AND (? IS NULL OR variant.protein_g >= ?)
	  AND (? IS NULL OR variant.kcal <= ?)
	  -- One LIKE over the joined fields, split by an unprintable separator so a match cannot span two fields.
	  AND (? IS NULL OR (
	    restaurant.name || char(31) || item.name || char(31) || COALESCE(item.category, '') || char(31) || COALESCE(item.description, '')
	  ) LIKE ? ESCAPE '!');
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      params.user_id,
      params.place,
      params.user_id,
      params.place,
      params.max_miles,
      params.max_miles,
      params.min_protein_g,
      params.min_protein_g,
      params.max_kcal,
      params.max_kcal,
      params.pattern,
      params.pattern,
    ]);

  return rows.map((data) => mapArrayToSelectRestaurantPicksResult(data));
}

function mapArrayToSelectRestaurantPicksResult(data: any) {
  const result: SelectRestaurantPicksResult = {
    restaurant_name: data[0],
    item_id: data[1],
    item_name: data[2],
    variant: data[3],
    price_cents: data[4],
    base_price_cents: data[5],
    kcal: data[6],
    protein_g: data[7],
    provenance: data[8],
    source_note: data[9],
    restaurant_id: data[10],
  };
  return result;
}
