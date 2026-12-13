import type { Database } from "better-sqlite3";

export type ListOpenMealPlansParams = {
  user_id: number;
  order_meal_id: number;
  today: string;
};

export type ListOpenMealPlansResult = {
  day: string;
  template_id: number | null;
};

export function listOpenMealPlans(
  db: Database,
  params: ListOpenMealPlansParams,
): ListOpenMealPlansResult[] {
  const sql = `
	SELECT day, template_id FROM planned_items
	WHERE user_id = ? AND order_meal_id = ? AND state = 'planned'
	AND day >= ? AND template_id IS NOT NULL;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.order_meal_id, params.today]);

  return rows.map((data) => mapArrayToListOpenMealPlansResult(data));
}

function mapArrayToListOpenMealPlansResult(data: any) {
  const result: ListOpenMealPlansResult = {
    day: data[0],
    template_id: data[1],
  };
  return result;
}
