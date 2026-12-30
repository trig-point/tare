import type { Database } from "better-sqlite3";

export type ListPlacedGroceryIntentsParams = {
  user_id: number;
  first_day: string;
  prep_day: string;
};

export type ListPlacedGroceryIntentsResult = {
  id: number;
  day: string;
};

export function listPlacedGroceryIntents(
  db: Database,
  params: ListPlacedGroceryIntentsParams,
): ListPlacedGroceryIntentsResult[] {
  const sql = `
	SELECT id, day FROM plan_order_intents
	WHERE user_id = ? AND purpose = 'groceries' AND state = 'placed'
	  AND day >= ? AND day < ?
	ORDER BY day, id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.first_day, params.prep_day]);

  return rows.map((data) => mapArrayToListPlacedGroceryIntentsResult(data));
}

function mapArrayToListPlacedGroceryIntentsResult(data: any) {
  const result: ListPlacedGroceryIntentsResult = {
    id: data[0],
    day: data[1],
  };
  return result;
}
