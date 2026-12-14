import type { Database } from "better-sqlite3";

export type InsertPrepInputOutcomeParams = {
  user_id: number | null;
  batch_id: number | null;
  position: number | null;
  generation: number | null;
  request_id: string | null;
  reason: string | null;
};

export type InsertPrepInputOutcomeResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertPrepInputOutcome(
  db: Database,
  params: InsertPrepInputOutcomeParams,
): InsertPrepInputOutcomeResult {
  const sql = `
	INSERT INTO prep_input_outcomes (user_id, batch_id, position, generation, request_id, reason)
	VALUES (?, ?, ?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.batch_id,
      params.position,
      params.generation,
      params.request_id,
      params.reason,
    ]) as InsertPrepInputOutcomeResult;
}
