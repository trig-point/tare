import type { Database } from "better-sqlite3";

export type ReadBatchLeaseParams = {
  user_id: number;
  batch_id: number;
  token: string;
  now: number;
};

export type ReadBatchLeaseResult = {
  token: string;
};

export function readBatchLease(
  db: Database,
  params: ReadBatchLeaseParams,
): ReadBatchLeaseResult[] {
  const sql = `
	SELECT token
	FROM grocery_batch_leases
	WHERE user_id = ? AND batch_id = ? AND token = ? AND expires_at > ?;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.batch_id, params.token, params.now]);

  return rows.map((data) => mapArrayToReadBatchLeaseResult(data));
}

function mapArrayToReadBatchLeaseResult(data: any) {
  const result: ReadBatchLeaseResult = {
    token: data[0],
  };
  return result;
}
