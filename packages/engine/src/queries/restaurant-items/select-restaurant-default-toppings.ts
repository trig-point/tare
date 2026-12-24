import type { Database } from "better-sqlite3";

export type SelectRestaurantDefaultToppingsParams = {
  user_id: number;
  item_ids: any;
};

export type SelectRestaurantDefaultToppingsResult = {
  item_id: number;
  variant: string;
  name: string;
  kcal: number;
};

export function selectRestaurantDefaultToppings(
  db: Database,
  params: SelectRestaurantDefaultToppingsParams,
): SelectRestaurantDefaultToppingsResult[] {
  const sql = `
	SELECT topping.item_id, topping.variant, topping.name, topping.kcal
	FROM restaurant_variant_toppings topping
	JOIN restaurant_item_variants variant
	  ON variant.item_id = topping.item_id AND variant.variant = topping.variant
	    AND variant.user_id = topping.user_id AND variant.gone_at IS NULL
	WHERE topping.user_id = ? AND topping.on_by_default = 1
	  AND topping.item_id IN (SELECT value FROM json_each(CAST(? AS TEXT)));
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.item_ids]);

  return rows.map((data) =>
    mapArrayToSelectRestaurantDefaultToppingsResult(data),
  );
}

function mapArrayToSelectRestaurantDefaultToppingsResult(data: any) {
  const result: SelectRestaurantDefaultToppingsResult = {
    item_id: data[0],
    variant: data[1],
    name: data[2],
    kcal: data[3],
  };
  return result;
}
