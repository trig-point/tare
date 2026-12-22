import type { Database } from "better-sqlite3";

export type SelectSuggestableFoodParams = {
  user_id: number;
  id: number;
};

export type SelectSuggestableFoodResult = {
  id: number;
};

export function selectSuggestableFood(
  db: Database,
  params: SelectSuggestableFoodParams,
): SelectSuggestableFoodResult | null {
  const sql = `
	SELECT id FROM foods
	WHERE user_id = ? AND id = ? AND NOT EXISTS (
	  SELECT 1 FROM regular_meals
	  WHERE regular_meals.user_id = ? AND regular_meals.food_id = ?
	    AND regular_meals.archived_at IS NOT NULL
	)
	LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.id, params.user_id, params.id]);

  return res ? mapArrayToSelectSuggestableFoodResult(res) : null;
}

function mapArrayToSelectSuggestableFoodResult(data: any) {
  const result: SelectSuggestableFoodResult = {
    id: data[0],
  };
  return result;
}
