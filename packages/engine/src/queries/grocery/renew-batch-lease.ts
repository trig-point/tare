import type { Database } from "better-sqlite3";

export type RenewBatchLeaseData = {
  expires_at: number;
};

export type RenewBatchLeaseParams = {
  user_id: number;
  batch_id: number;
  token: string;
  now: number;
};

export type RenewBatchLeaseResult = {
  token: string;
};

export function renewBatchLease(
  db: Database,
  data: RenewBatchLeaseData,
  params: RenewBatchLeaseParams,
): RenewBatchLeaseResult[] {
  const sql = `
	UPDATE grocery_batch_leases SET expires_at = MAX(expires_at, ?)
	WHERE user_id = ? AND batch_id = ? AND token = ? AND expires_at > ?
	RETURNING token;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      data.expires_at,
      params.user_id,
      params.batch_id,
      params.token,
      params.now,
    ]);

  return rows.map((data) => mapArrayToRenewBatchLeaseResult(data));
}

function mapArrayToRenewBatchLeaseResult(data: any) {
  const result: RenewBatchLeaseResult = {
    token: data[0],
  };
  return result;
}
