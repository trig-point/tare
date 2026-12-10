import type { Database } from "better-sqlite3";

export type SelectRestaurantCatalogDistancesParams = {
  user_id: number;
};

export type SelectRestaurantCatalogDistancesResult = {
  restaurant_id: number;
  place: string;
  miles: number;
};

export function selectRestaurantCatalogDistances(
  db: Database,
  params: SelectRestaurantCatalogDistancesParams,
): SelectRestaurantCatalogDistancesResult[] {
  const sql = `
	SELECT restaurant_id, place, miles FROM restaurant_distances
	WHERE user_id = ?
	ORDER BY place, restaurant_id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) =>
    mapArrayToSelectRestaurantCatalogDistancesResult(data),
  );
}

function mapArrayToSelectRestaurantCatalogDistancesResult(data: any) {
  const result: SelectRestaurantCatalogDistancesResult = {
    restaurant_id: data[0],
    place: data[1],
    miles: data[2],
  };
  return result;
}
