import type { Database } from "better-sqlite3";

export type CountOpenMealPlansParams = {
  user_id: number;
  order_meal_id: number;
  except_id: number;
  today: string;
};

export type CountOpenMealPlansResult = {
  count: number;
};

export function countOpenMealPlans(
  db: Database,
  params: CountOpenMealPlansParams,
): CountOpenMealPlansResult | null {
  const sql = `
	SELECT COUNT(*) AS count FROM planned_items
	WHERE user_id = ? AND order_meal_id = ? AND state = 'planned' AND id != ?
	AND day >= ? AND template_id IS NOT NULL;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.order_meal_id,
      params.except_id,
      params.today,
    ]);

  return res ? mapArrayToCountOpenMealPlansResult(res) : null;
}

function mapArrayToCountOpenMealPlansResult(data: any) {
  const result: CountOpenMealPlansResult = {
    count: data[0],
  };
  return result;
}
