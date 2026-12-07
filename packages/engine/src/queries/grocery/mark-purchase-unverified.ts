import type { Database } from "better-sqlite3";

export type MarkPurchaseUnverifiedParams = {
  request_id: number;
};

export type MarkPurchaseUnverifiedResult = {
  changes: number;
};

export function markPurchaseUnverified(
  db: Database,
  params: MarkPurchaseUnverifiedParams,
): MarkPurchaseUnverifiedResult {
  const sql = `
	UPDATE grocery_steps SET reason = 'not_verified'
	WHERE request_id = ? AND kind = 'stock_add' AND state = 'uncertain';
	
	`;
  return db
    .prepare(sql)
    .run([params.request_id]) as MarkPurchaseUnverifiedResult;
}
