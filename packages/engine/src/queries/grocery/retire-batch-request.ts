import type { Database } from "better-sqlite3";

export type RetireBatchRequestParams = {
  batch_id: number;
  number: number;
};

export type RetireBatchRequestResult = {
  changes: number;
};

export function retireBatchRequest(
  db: Database,
  params: RetireBatchRequestParams,
): RetireBatchRequestResult {
  const sql = `
	UPDATE grocery_batch_request_ids SET retired = 1
	WHERE batch_id = ? AND line_number = ? AND retired = 0;
	
	`;
  return db
    .prepare(sql)
    .run([params.batch_id, params.number]) as RetireBatchRequestResult;
}
