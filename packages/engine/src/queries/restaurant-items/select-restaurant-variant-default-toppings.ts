import type { Database } from "better-sqlite3";

export type SelectRestaurantVariantDefaultToppingsParams = {
  user_id: number;
  item_id: number;
  variant: string;
};

export type SelectRestaurantVariantDefaultToppingsResult = {
  name: string;
  kcal: number;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
};

export function selectRestaurantVariantDefaultToppings(
  db: Database,
  params: SelectRestaurantVariantDefaultToppingsParams,
): SelectRestaurantVariantDefaultToppingsResult[] {
  const sql = `
	SELECT name, kcal, protein_g, carbs_g, fat_g FROM restaurant_variant_toppings
	WHERE user_id = ? AND item_id = ? AND variant = ? AND on_by_default = 1
	ORDER BY name;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.item_id, params.variant]);

  return rows.map((data) =>
    mapArrayToSelectRestaurantVariantDefaultToppingsResult(data),
  );
}

function mapArrayToSelectRestaurantVariantDefaultToppingsResult(data: any) {
  const result: SelectRestaurantVariantDefaultToppingsResult = {
    name: data[0],
    kcal: data[1],
    protein_g: data[2],
    carbs_g: data[3],
    fat_g: data[4],
  };
  return result;
}
