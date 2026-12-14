import type { Database } from "better-sqlite3";

export type InsertWeekApprovalIntentParams = {
  user_id: number;
  approval_id: number | null;
  intent_id: number | null;
};

export type InsertWeekApprovalIntentResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertWeekApprovalIntent(
  db: Database,
  params: InsertWeekApprovalIntentParams,
): InsertWeekApprovalIntentResult {
  const sql = `
	INSERT INTO plan_week_approval_intents (user_id, approval_id, intent_id)
	VALUES (?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.approval_id,
      params.intent_id,
    ]) as InsertWeekApprovalIntentResult;
}
