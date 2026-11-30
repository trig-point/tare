import type { Database } from "better-sqlite3";

export type InsertBatchLineParams = {
  batch_id: number | null;
  number: number | null;
};

export type InsertBatchLineResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertBatchLine(
  db: Database,
  params: InsertBatchLineParams,
): InsertBatchLineResult {
  const sql = `
	INSERT INTO grocery_batch_lines (batch_id, number, state)
	VALUES (?, ?, 'draft');
	
	`;
  return db
    .prepare(sql)
    .run([params.batch_id, params.number]) as InsertBatchLineResult;
}
