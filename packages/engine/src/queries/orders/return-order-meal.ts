import type { Database } from "better-sqlite3";

export type ReturnOrderMealData = {
  updated_at: string;
};

export type ReturnOrderMealParams = {
  user_id: number;
  id: number;
};

export type ReturnOrderMealResult = {
  id: number;
  quantity: number;
  revision: number;
};

export function returnOrderMeal(
  db: Database,
  data: ReturnOrderMealData,
  params: ReturnOrderMealParams,
): ReturnOrderMealResult | null {
  const sql = `
	UPDATE order_meals SET quantity = quantity + 1, revision = revision + 1, updated_at = ?
	WHERE user_id = ? AND id = ?
	RETURNING id, quantity, revision;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([data.updated_at, params.user_id, params.id]);

  return res ? mapArrayToReturnOrderMealResult(res) : null;
}

function mapArrayToReturnOrderMealResult(data: any) {
  const result: ReturnOrderMealResult = {
    id: data[0],
    quantity: data[1],
    revision: data[2],
  };
  return result;
}
