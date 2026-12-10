import type { Database } from "better-sqlite3";

export type SelectRestaurantItemOwnerParams = {
  user_id: number;
  item_id: number;
};

export type SelectRestaurantItemOwnerResult = {
  id: number;
  name: string;
  restaurant_name: string;
};

export function selectRestaurantItemOwner(
  db: Database,
  params: SelectRestaurantItemOwnerParams,
): SelectRestaurantItemOwnerResult | null {
  const sql = `
	SELECT item.id, item.name, restaurant.name AS restaurant_name
	FROM restaurant_items item
	JOIN restaurants restaurant ON restaurant.id = item.restaurant_id AND restaurant.user_id = item.user_id
	WHERE item.user_id = ? AND item.id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.item_id]);

  return res ? mapArrayToSelectRestaurantItemOwnerResult(res) : null;
}

function mapArrayToSelectRestaurantItemOwnerResult(data: any) {
  const result: SelectRestaurantItemOwnerResult = {
    id: data[0],
    name: data[1],
    restaurant_name: data[2],
  };
  return result;
}
