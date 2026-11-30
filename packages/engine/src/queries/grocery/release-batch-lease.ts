import type { Database } from "better-sqlite3";

export type ReleaseBatchLeaseParams = {
  user_id: number;
  batch_id: number;
  token: string;
};

export type ReleaseBatchLeaseResult = {
  token: string;
};

export function releaseBatchLease(
  db: Database,
  params: ReleaseBatchLeaseParams,
): ReleaseBatchLeaseResult[] {
  const sql = `
	DELETE FROM grocery_batch_leases
	WHERE user_id = ? AND batch_id = ? AND token = ?
	RETURNING token;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.batch_id, params.token]);

  return rows.map((data) => mapArrayToReleaseBatchLeaseResult(data));
}

function mapArrayToReleaseBatchLeaseResult(data: any) {
  const result: ReleaseBatchLeaseResult = {
    token: data[0],
  };
  return result;
}
