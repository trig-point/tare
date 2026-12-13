import type { Database } from "better-sqlite3";

export type InsertPlanWeekParams = {
  user_id: number;
  start_day: string;
  created_at: string;
};

export type InsertPlanWeekResult = {
  id: number;
  user_id: number;
  start_day: string;
  state: string;
  change_note: string | null;
  revision: number;
  created_at: string;
};

export function insertPlanWeek(
  db: Database,
  params: InsertPlanWeekParams,
): InsertPlanWeekResult | null {
  const sql = `
	INSERT INTO plan_weeks (user_id, start_day, created_at) VALUES (?, ?, ?)
	RETURNING id, user_id, start_day, state, change_note, revision, created_at
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.start_day, params.created_at]);

  return res ? mapArrayToInsertPlanWeekResult(res) : null;
}

function mapArrayToInsertPlanWeekResult(data: any) {
  const result: InsertPlanWeekResult = {
    id: data[0],
    user_id: data[1],
    start_day: data[2],
    state: data[3],
    change_note: data[4],
    revision: data[5],
    created_at: data[6],
  };
  return result;
}
