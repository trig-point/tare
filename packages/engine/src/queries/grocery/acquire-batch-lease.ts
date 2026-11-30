import type { Database } from "better-sqlite3";

export type AcquireBatchLeaseParams = {
  user_id: number | null;
  batch_id: number;
  token: string;
  expires_at: number;
};

export type AcquireBatchLeaseResult = {
  token: string;
};

export function acquireBatchLease(
  db: Database,
  params: AcquireBatchLeaseParams,
): AcquireBatchLeaseResult | null {
  const sql = `
	INSERT INTO grocery_batch_leases (user_id, batch_id, token, expires_at)
	VALUES (?, ?, ?, ?)
	ON CONFLICT(user_id) DO NOTHING
	RETURNING token;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.batch_id, params.token, params.expires_at]);

  return res ? mapArrayToAcquireBatchLeaseResult(res) : null;
}

function mapArrayToAcquireBatchLeaseResult(data: any) {
  const result: AcquireBatchLeaseResult = {
    token: data[0],
  };
  return result;
}
