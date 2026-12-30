import type { Database } from "better-sqlite3";

export type SelectTakenBackPurchaseParams = {
  user_id: number;
  batch_id: number;
};

export type SelectTakenBackPurchaseResult = {
  id: number;
};

export function selectTakenBackPurchase(
  db: Database,
  params: SelectTakenBackPurchaseParams,
): SelectTakenBackPurchaseResult | null {
  const sql = `
	SELECT id FROM prep_batch_purchases
	WHERE user_id = ? AND batch_id = ? AND taken_back_at IS NOT NULL
	LIMIT 1
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.batch_id]);

  return res ? mapArrayToSelectTakenBackPurchaseResult(res) : null;
}

function mapArrayToSelectTakenBackPurchaseResult(data: any) {
  const result: SelectTakenBackPurchaseResult = {
    id: data[0],
  };
  return result;
}
