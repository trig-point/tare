import type { Database } from "better-sqlite3";

export type SelectPlannedItemParams = {
  user_id: number;
  id: number;
};

export type SelectPlannedItemResult = {
  id: number;
  user_id: number;
  day: string;
  template_id: number | null;
  position: number | null;
  order_meal_id: number | null;
  food_id: number | null;
  servings: number | null;
  state: string;
  revision: number;
  created_at: string;
  updated_at: string;
  purchase: string | null;
};

export function selectPlannedItem(
  db: Database,
  params: SelectPlannedItemParams,
): SelectPlannedItemResult | null {
  const sql = `
	SELECT * FROM planned_items WHERE user_id = ? AND id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.id]);

  return res ? mapArrayToSelectPlannedItemResult(res) : null;
}

function mapArrayToSelectPlannedItemResult(data: any) {
  const result: SelectPlannedItemResult = {
    id: data[0],
    user_id: data[1],
    day: data[2],
    template_id: data[3],
    position: data[4],
    order_meal_id: data[5],
    food_id: data[6],
    servings: data[7],
    state: data[8],
    revision: data[9],
    created_at: data[10],
    updated_at: data[11],
    purchase: data[12],
  };
  return result;
}
