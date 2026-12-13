import type { Database } from "better-sqlite3";

export type InsertPlanPayerParams = {
  user_id: number;
  name: string;
  daily_cents: number | null;
  weekday_mask: number;
  delivery: string;
  groceries: number;
  lunch: number;
};

export type InsertPlanPayerResult = {
  id: number;
};

export function insertPlanPayer(
  db: Database,
  params: InsertPlanPayerParams,
): InsertPlanPayerResult | null {
  const sql = `
	INSERT INTO plan_payers (user_id, name, daily_cents, weekday_mask, delivery, groceries, lunch)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	RETURNING id
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.name,
      params.daily_cents,
      params.weekday_mask,
      params.delivery,
      params.groceries,
      params.lunch,
    ]);

  return res ? mapArrayToInsertPlanPayerResult(res) : null;
}

function mapArrayToInsertPlanPayerResult(data: any) {
  const result: InsertPlanPayerResult = {
    id: data[0],
  };
  return result;
}
