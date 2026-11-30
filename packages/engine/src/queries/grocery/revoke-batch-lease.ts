import type { Database } from "better-sqlite3";

export type RevokeBatchLeaseParams = {
  user_id: number;
  batch_id: number;
};

export type RevokeBatchLeaseResult = {
  changes: number;
};

export function revokeBatchLease(
  db: Database,
  params: RevokeBatchLeaseParams,
): RevokeBatchLeaseResult {
  const sql = `
	DELETE FROM grocery_batch_leases WHERE user_id = ? AND batch_id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.batch_id]) as RevokeBatchLeaseResult;
}
