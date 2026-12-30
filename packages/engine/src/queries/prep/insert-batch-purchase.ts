import type { Database } from "better-sqlite3";

export type InsertBatchPurchaseParams = {
  user_id: number;
  batch_id: number;
  mutation_id: string;
  source: string;
  order_intent_id: number | null;
  created_at: string;
};

export type InsertBatchPurchaseResult = {
  id: number;
  batch_id: number;
  source: string;
  created_at: string;
  taken_back_at: string | null;
};

export function insertBatchPurchase(
  db: Database,
  params: InsertBatchPurchaseParams,
): InsertBatchPurchaseResult | null {
  const sql = `
	INSERT INTO prep_batch_purchases (user_id, batch_id, mutation_id, source, order_intent_id, created_at)
	VALUES (?, ?, ?, ?, ?, ?)
	RETURNING id, batch_id, source, created_at, taken_back_at
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.batch_id,
      params.mutation_id,
      params.source,
      params.order_intent_id,
      params.created_at,
    ]);

  return res ? mapArrayToInsertBatchPurchaseResult(res) : null;
}

function mapArrayToInsertBatchPurchaseResult(data: any) {
  const result: InsertBatchPurchaseResult = {
    id: data[0],
    batch_id: data[1],
    source: data[2],
    created_at: data[3],
    taken_back_at: data[4],
  };
  return result;
}
