import type { Database } from "better-sqlite3";

export type SelectActivePurchaseParams = {
  user_id: number;
  batch_id: number;
};

export type SelectActivePurchaseResult = {
  id: number;
};

export function selectActivePurchase(
  db: Database,
  params: SelectActivePurchaseParams,
): SelectActivePurchaseResult[] {
  const sql = `
	SELECT id FROM prep_batch_purchases
	WHERE user_id = ? AND batch_id = ? AND taken_back_at IS NULL
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToSelectActivePurchaseResult(data));
}

function mapArrayToSelectActivePurchaseResult(data: any) {
  const result: SelectActivePurchaseResult = {
    id: data[0],
  };
  return result;
}
