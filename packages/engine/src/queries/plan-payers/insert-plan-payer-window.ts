import type { Database } from "better-sqlite3";

export type InsertPlanPayerWindowParams = {
  user_id: number;
  payer_id: number | null;
  start_minute: number | null;
  end_minute: number;
};

export type InsertPlanPayerWindowResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertPlanPayerWindow(
  db: Database,
  params: InsertPlanPayerWindowParams,
): InsertPlanPayerWindowResult {
  const sql = `
	INSERT INTO plan_payer_windows (user_id, payer_id, start_minute, end_minute)
	VALUES (?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.payer_id,
      params.start_minute,
      params.end_minute,
    ]) as InsertPlanPayerWindowResult;
}
