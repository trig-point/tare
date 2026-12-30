import type { Database } from "better-sqlite3";

export type SelectPurchaseByMutationParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectPurchaseByMutationResult = {
  id: number;
  batch_id: number;
  source: string;
  order_intent_id: number | null;
  created_at: string;
  taken_back_at: string | null;
};

export function selectPurchaseByMutation(
  db: Database,
  params: SelectPurchaseByMutationParams,
): SelectPurchaseByMutationResult[] {
  const sql = `
	SELECT id, batch_id, source, order_intent_id, created_at, taken_back_at FROM prep_batch_purchases
	WHERE user_id = ? AND mutation_id = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) => mapArrayToSelectPurchaseByMutationResult(data));
}

function mapArrayToSelectPurchaseByMutationResult(data: any) {
  const result: SelectPurchaseByMutationResult = {
    id: data[0],
    batch_id: data[1],
    source: data[2],
    order_intent_id: data[3],
    created_at: data[4],
    taken_back_at: data[5],
  };
  return result;
}
