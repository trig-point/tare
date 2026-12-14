import type { Database } from "better-sqlite3";

export type InsertPrepContainerActionParams = {
  user_id: number | null;
  mutation_id: string;
  action: string;
  container_id: number;
  request_hash: string;
  result: string;
  created_at: string;
};

export type InsertPrepContainerActionResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertPrepContainerAction(
  db: Database,
  params: InsertPrepContainerActionParams,
): InsertPrepContainerActionResult {
  const sql = `
	INSERT INTO prep_container_actions (user_id, mutation_id, action, container_id, request_hash, result, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.mutation_id,
      params.action,
      params.container_id,
      params.request_hash,
      params.result,
      params.created_at,
    ]) as InsertPrepContainerActionResult;
}
