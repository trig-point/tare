import type { Database } from "better-sqlite3";

export type UpdatePlanPayerData = {
  name: string;
  daily_cents: number | null;
  weekday_mask: number;
  delivery: string;
  groceries: number;
  lunch: number;
};

export type UpdatePlanPayerParams = {
  user_id: number;
  id: number;
};

export type UpdatePlanPayerResult = {
  changes: number;
};

export function updatePlanPayer(
  db: Database,
  data: UpdatePlanPayerData,
  params: UpdatePlanPayerParams,
): UpdatePlanPayerResult {
  const sql = `
	UPDATE plan_payers
	SET name = ?, daily_cents = ?, weekday_mask = ?, delivery = ?, groceries = ?, lunch = ?
	WHERE user_id = ? AND id = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.name,
      data.daily_cents,
      data.weekday_mask,
      data.delivery,
      data.groceries,
      data.lunch,
      params.user_id,
      params.id,
    ]) as UpdatePlanPayerResult;
}
