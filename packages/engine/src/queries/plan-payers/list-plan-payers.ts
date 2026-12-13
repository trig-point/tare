import type { Database } from "better-sqlite3";

export type ListPlanPayersParams = {
  user_id: number;
};

export type ListPlanPayersResult = {
  id: number;
  name: string;
  daily_cents: number | null;
  weekday_mask: number;
  delivery: string;
  groceries: number;
  lunch: number;
};

export function listPlanPayers(
  db: Database,
  params: ListPlanPayersParams,
): ListPlanPayersResult[] {
  const sql = `
	SELECT id, name, daily_cents, weekday_mask, delivery, groceries, lunch
	FROM plan_payers WHERE user_id = ? AND archived_at IS NULL ORDER BY name
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListPlanPayersResult(data));
}

function mapArrayToListPlanPayersResult(data: any) {
  const result: ListPlanPayersResult = {
    id: data[0],
    name: data[1],
    daily_cents: data[2],
    weekday_mask: data[3],
    delivery: data[4],
    groceries: data[5],
    lunch: data[6],
  };
  return result;
}
