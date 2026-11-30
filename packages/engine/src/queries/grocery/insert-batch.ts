import type { Database } from "better-sqlite3";

export type InsertBatchParams = {
  user_id: number;
  generation: number;
  restore_nonce: string;
};

export type InsertBatchResult = {
  id: number;
  user_id: number;
  state: string;
  revision: number;
  generation: number;
  restore_nonce: string;
};

export function insertBatch(
  db: Database,
  params: InsertBatchParams,
): InsertBatchResult | null {
  const sql = `
	INSERT INTO grocery_batches (user_id, state, generation, restore_nonce)
	VALUES (?, 'active', ?, ?)
	RETURNING *;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.generation, params.restore_nonce]);

  return res ? mapArrayToInsertBatchResult(res) : null;
}

function mapArrayToInsertBatchResult(data: any) {
  const result: InsertBatchResult = {
    id: data[0],
    user_id: data[1],
    state: data[2],
    revision: data[3],
    generation: data[4],
    restore_nonce: data[5],
  };
  return result;
}
