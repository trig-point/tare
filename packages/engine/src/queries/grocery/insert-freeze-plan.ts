import type { Database } from "better-sqlite3";

export type InsertFreezePlanParams = {
  freeze_id: number | null;
  number: number | null;
  plan_hash: string;
  plan: string;
  runner_id: string;
};

export type InsertFreezePlanResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertFreezePlan(
  db: Database,
  params: InsertFreezePlanParams,
): InsertFreezePlanResult {
  const sql = `
	INSERT INTO grocery_freeze_plans (freeze_id, number, plan_hash, plan, runner_id)
	VALUES (?, ?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.freeze_id,
      params.number,
      params.plan_hash,
      params.plan,
      params.runner_id,
    ]) as InsertFreezePlanResult;
}
