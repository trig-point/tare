import type { Database } from "better-sqlite3";

export type InsertOrderPreviewParams = {
  order_id: number;
  order_revision: number;
  selected: string;
  snapshot_hash: string;
  plans: string;
  waiting: string;
  generation: number;
  restore_nonce: string;
  created_at: string;
};

export type InsertOrderPreviewResult = {
  id: number;
};

export function insertOrderPreview(
  db: Database,
  params: InsertOrderPreviewParams,
): InsertOrderPreviewResult | null {
  const sql = `
	INSERT INTO grocery_order_previews (order_id, order_revision, selected, snapshot_hash,
	  plans, waiting, generation, restore_nonce, state, created_at)
	VALUES (?, ?, ?, ?,
	  ?, ?, ?, ?, 'active', ?)
	RETURNING id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.order_id,
      params.order_revision,
      params.selected,
      params.snapshot_hash,
      params.plans,
      params.waiting,
      params.generation,
      params.restore_nonce,
      params.created_at,
    ]);

  return res ? mapArrayToInsertOrderPreviewResult(res) : null;
}

function mapArrayToInsertOrderPreviewResult(data: any) {
  const result: InsertOrderPreviewResult = {
    id: data[0],
  };
  return result;
}
