import type { Database } from "better-sqlite3";

export type ClearExpiredBatchLeaseParams = {
  user_id: number;
  now: number;
};

export type ClearExpiredBatchLeaseResult = {
  changes: number;
};

export function clearExpiredBatchLease(
  db: Database,
  params: ClearExpiredBatchLeaseParams,
): ClearExpiredBatchLeaseResult {
  const sql = `
	DELETE FROM grocery_batch_leases WHERE user_id = ? AND expires_at <= ?;
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.now]) as ClearExpiredBatchLeaseResult;
}
