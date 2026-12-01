import type { Database } from "better-sqlite3";

export type ReadOrderPreviewParams = {
  id: number;
  user_id: number;
};

export type ReadOrderPreviewResult = {
  id: number;
  order_id: number;
  order_revision: number;
  selected: string;
  snapshot_hash: string;
  plans: string;
  waiting: string;
  generation: number;
  restore_nonce: string;
  state: string;
  issuer: string;
  source_order_id: string;
};

export function readOrderPreview(
  db: Database,
  params: ReadOrderPreviewParams,
): ReadOrderPreviewResult | null {
  const sql = `
	SELECT preview.id, preview.order_id, preview.order_revision, preview.selected,
	  preview.snapshot_hash, preview.plans, preview.waiting, preview.generation,
	  preview.restore_nonce, preview.state, orders.issuer, orders.source_order_id
	FROM grocery_order_previews AS preview
	JOIN grocery_orders AS orders ON orders.id = preview.order_id
	WHERE preview.id = ? AND orders.user_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.id, params.user_id]);

  return res ? mapArrayToReadOrderPreviewResult(res) : null;
}

function mapArrayToReadOrderPreviewResult(data: any) {
  const result: ReadOrderPreviewResult = {
    id: data[0],
    order_id: data[1],
    order_revision: data[2],
    selected: data[3],
    snapshot_hash: data[4],
    plans: data[5],
    waiting: data[6],
    generation: data[7],
    restore_nonce: data[8],
    state: data[9],
    issuer: data[10],
    source_order_id: data[11],
  };
  return result;
}
