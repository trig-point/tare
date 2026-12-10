import type { Database } from "better-sqlite3";

export type SelectRestaurantDistancesParams = {
  user_id: number;
  place: string;
};

export type SelectRestaurantDistancesResult = {
  restaurant_id: number;
  miles: number;
};

export function selectRestaurantDistances(
  db: Database,
  params: SelectRestaurantDistancesParams,
): SelectRestaurantDistancesResult[] {
  const sql = `
	SELECT restaurant_id, miles FROM restaurant_distances
	WHERE user_id = ? AND place = ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.place]);

  return rows.map((data) => mapArrayToSelectRestaurantDistancesResult(data));
}

function mapArrayToSelectRestaurantDistancesResult(data: any) {
  const result: SelectRestaurantDistancesResult = {
    restaurant_id: data[0],
    miles: data[1],
  };
  return result;
}
