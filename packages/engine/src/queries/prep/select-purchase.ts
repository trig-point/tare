import type { Database } from "better-sqlite3";

export type SelectPurchaseParams = {
  user_id: number;
  id: number;
};

export type SelectPurchaseResult = {
  id: number;
  batch_id: number;
  source: string;
  created_at: string;
  taken_back_at: string | null;
};

export function selectPurchase(
  db: Database,
  params: SelectPurchaseParams,
): SelectPurchaseResult[] {
  const sql = `
	SELECT id, batch_id, source, created_at, taken_back_at FROM prep_batch_purchases
	WHERE user_id = ? AND id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectPurchaseResult(data));
}

function mapArrayToSelectPurchaseResult(data: any) {
  const result: SelectPurchaseResult = {
    id: data[0],
    batch_id: data[1],
    source: data[2],
    created_at: data[3],
    taken_back_at: data[4],
  };
  return result;
}
