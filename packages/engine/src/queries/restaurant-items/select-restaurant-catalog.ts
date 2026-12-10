import type { Database } from "better-sqlite3";

export type SelectRestaurantCatalogParams = {
  user_id: number;
};

export type SelectRestaurantCatalogResult = {
  restaurant_id: number;
  restaurant_name: string;
  item_id: number;
  item_name: string;
  category: string | null;
  description: string | null;
  last_seen: string;
  variant: string | null;
  price_cents: number | null;
  base_price_cents: number | null;
  kcal: number | null;
  kcal_low: number | null;
  kcal_high: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  provenance: string | null;
  source_note: string | null;
};

export function selectRestaurantCatalog(
  db: Database,
  params: SelectRestaurantCatalogParams,
): SelectRestaurantCatalogResult[] {
  const sql = `
	SELECT
	  restaurant.id AS restaurant_id,
	  restaurant.name AS restaurant_name,
	  item.id AS item_id,
	  item.name AS item_name,
	  item.category,
	  item.description,
	  item.last_seen,
	  variant.variant,
	  variant.price_cents,
	  (SELECT base.price_cents FROM restaurant_item_variants base
	    WHERE base.item_id = item.id AND base.variant = '' AND base.gone_at IS NULL) AS base_price_cents,
	  variant.kcal,
	  variant.kcal_low,
	  variant.kcal_high,
	  variant.protein_g,
	  variant.carbs_g,
	  variant.fat_g,
	  variant.provenance,
	  variant.source_note
	FROM restaurant_items item
	JOIN restaurants restaurant ON restaurant.id = item.restaurant_id AND restaurant.user_id = item.user_id
	LEFT JOIN restaurant_item_variants variant
	  ON variant.item_id = item.id AND variant.user_id = item.user_id AND variant.gone_at IS NULL
	WHERE item.user_id = ? AND item.gone_at IS NULL
	ORDER BY restaurant.name, item.name, item.id, variant.variant;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToSelectRestaurantCatalogResult(data));
}

function mapArrayToSelectRestaurantCatalogResult(data: any) {
  const result: SelectRestaurantCatalogResult = {
    restaurant_id: data[0],
    restaurant_name: data[1],
    item_id: data[2],
    item_name: data[3],
    category: data[4],
    description: data[5],
    last_seen: data[6],
    variant: data[7],
    price_cents: data[8],
    base_price_cents: data[9],
    kcal: data[10],
    kcal_low: data[11],
    kcal_high: data[12],
    protein_g: data[13],
    carbs_g: data[14],
    fat_g: data[15],
    provenance: data[16],
    source_note: data[17],
  };
  return result;
}
