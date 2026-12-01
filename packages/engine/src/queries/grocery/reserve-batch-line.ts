import type { Database } from "better-sqlite3";

export type ReserveBatchLineParams = {
  user_id: number | null;
  batch_id: number;
  line_number: number;
  mutation_id: string;
};

export type ReserveBatchLineResult = {
  changes: number;
  lastInsertRowid: number;
};

export function reserveBatchLine(
  db: Database,
  params: ReserveBatchLineParams,
): ReserveBatchLineResult {
  const sql = `
	INSERT INTO grocery_batch_request_ids (user_id, batch_id, line_number, mutation_id)
	VALUES (?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.batch_id,
      params.line_number,
      params.mutation_id,
    ]) as ReserveBatchLineResult;
}
