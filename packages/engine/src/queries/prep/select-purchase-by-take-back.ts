import type { Database } from "better-sqlite3";

export type SelectPurchaseByTakeBackParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectPurchaseByTakeBackResult = {
  id: number;
  batch_id: number;
  source: string;
  created_at: string;
  taken_back_at: string | null;
};

export function selectPurchaseByTakeBack(
  db: Database,
  params: SelectPurchaseByTakeBackParams,
): SelectPurchaseByTakeBackResult[] {
  const sql = `
	SELECT id, batch_id, source, created_at, taken_back_at FROM prep_batch_purchases
	WHERE user_id = ? AND taken_back_mutation_id = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) => mapArrayToSelectPurchaseByTakeBackResult(data));
}

function mapArrayToSelectPurchaseByTakeBackResult(data: any) {
  const result: SelectPurchaseByTakeBackResult = {
    id: data[0],
    batch_id: data[1],
    source: data[2],
    created_at: data[3],
    taken_back_at: data[4],
  };
  return result;
}
