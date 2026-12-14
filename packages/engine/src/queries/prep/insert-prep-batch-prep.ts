import type { Database } from "better-sqlite3";

export type InsertPrepBatchPrepParams = {
  user_id: number | null;
  batch_id: number | null;
  mutation_id: string;
  prep_day: string;
  spoil_by: string;
  released: string;
  created_at: string;
};

export type InsertPrepBatchPrepResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertPrepBatchPrep(
  db: Database,
  params: InsertPrepBatchPrepParams,
): InsertPrepBatchPrepResult {
  const sql = `
	INSERT INTO prep_batch_preps (user_id, batch_id, mutation_id, prep_day, spoil_by, released, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.batch_id,
      params.mutation_id,
      params.prep_day,
      params.spoil_by,
      params.released,
      params.created_at,
    ]) as InsertPrepBatchPrepResult;
}
