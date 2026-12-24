import type { Database } from "better-sqlite3";

export type SearchOwnFoodsParams = {
  user_id: number;
  words: any;
  phrase: string;
};

export type SearchOwnFoodsResult = {
  id: number;
  name: string;
  serving_size: number | null;
  serving_unit: string | null;
  kcal: number | null;
  protein_g: number | null;
  restaurant: string | null;
  kcal_low: number | null;
  kcal_high: number | null;
};

export function searchOwnFoods(
  db: Database,
  params: SearchOwnFoodsParams,
): SearchOwnFoodsResult[] {
  const sql = `
	SELECT id, name, serving_size, serving_unit, kcal, protein_g, restaurant, kcal_low, kcal_high FROM foods
	WHERE user_id = ?
	AND NOT EXISTS (
	  SELECT 1 FROM json_each(CAST(? AS TEXT)) AS word
	  WHERE foods.name NOT LIKE '%' || word.value || '%' ESCAPE '!'
	)
	AND NOT EXISTS (
	  SELECT 1 FROM regular_meals
	  WHERE regular_meals.user_id = foods.user_id AND regular_meals.food_id = foods.id
	    AND regular_meals.archived_at IS NOT NULL
	)
	ORDER BY
	  -- Exact and whole-phrase matches rank first, so the 20-row limit drops looser ones.
	  CASE
	    WHEN name LIKE ? ESCAPE '!' THEN 0
	    WHEN name LIKE '%' || ? || '%' ESCAPE '!' THEN 1
	    ELSE 2
	  END,
	  name, id
	LIMIT 20;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.words, params.phrase, params.phrase]);

  return rows.map((data) => mapArrayToSearchOwnFoodsResult(data));
}

function mapArrayToSearchOwnFoodsResult(data: any) {
  const result: SearchOwnFoodsResult = {
    id: data[0],
    name: data[1],
    serving_size: data[2],
    serving_unit: data[3],
    kcal: data[4],
    protein_g: data[5],
    restaurant: data[6],
    kcal_low: data[7],
    kcal_high: data[8],
  };
  return result;
}
