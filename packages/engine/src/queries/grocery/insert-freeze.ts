import type { Database } from "better-sqlite3";

export type InsertFreezeParams = {
  user_id: number;
  order_id: number;
  order_revision: number;
  preview_id: number;
  snapshot_hash: string;
  generation: number;
  restore_nonce: string;
  created_at: string;
};

export type InsertFreezeResult = {
  id: number;
};

export function insertFreeze(
  db: Database,
  params: InsertFreezeParams,
): InsertFreezeResult | null {
  const sql = `
	INSERT INTO grocery_freezes (user_id, order_id, order_revision, preview_id, snapshot_hash, generation, restore_nonce, state, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, 'frozen', ?)
	RETURNING id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.order_id,
      params.order_revision,
      params.preview_id,
      params.snapshot_hash,
      params.generation,
      params.restore_nonce,
      params.created_at,
    ]);

  return res ? mapArrayToInsertFreezeResult(res) : null;
}

function mapArrayToInsertFreezeResult(data: any) {
  const result: InsertFreezeResult = {
    id: data[0],
  };
  return result;
}
