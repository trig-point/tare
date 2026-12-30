import type { Database } from "better-sqlite3";

export type InsertPersonPurchaseParams = {
  user_id: number;
  batch_id: number;
  mutation_id: string;
  created_at: string;
};

export type InsertPersonPurchaseResult = {
  id: number;
  batch_id: number;
  source: string;
  created_at: string;
  taken_back_at: string | null;
};

export function insertPersonPurchase(
  db: Database,
  params: InsertPersonPurchaseParams,
): InsertPersonPurchaseResult | null {
  const sql = `
	INSERT INTO prep_batch_purchases (user_id, batch_id, mutation_id, source, created_at)
	VALUES (?, ?, ?, 'person', ?)
	RETURNING id, batch_id, source, created_at, taken_back_at
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.batch_id,
      params.mutation_id,
      params.created_at,
    ]);

  return res ? mapArrayToInsertPersonPurchaseResult(res) : null;
}

function mapArrayToInsertPersonPurchaseResult(data: any) {
  const result: InsertPersonPurchaseResult = {
    id: data[0],
    batch_id: data[1],
    source: data[2],
    created_at: data[3],
    taken_back_at: data[4],
  };
  return result;
}
