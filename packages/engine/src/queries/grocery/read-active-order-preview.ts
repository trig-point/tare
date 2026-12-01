import type { Database } from "better-sqlite3";

export type ReadActiveOrderPreviewParams = {
  order_id: number;
  order_revision: number;
};

export type ReadActiveOrderPreviewResult = {
  id: number;
  snapshot_hash: string;
};

export function readActiveOrderPreview(
  db: Database,
  params: ReadActiveOrderPreviewParams,
): ReadActiveOrderPreviewResult | null {
  const sql = `
	SELECT id, snapshot_hash FROM grocery_order_previews
	WHERE order_id = ? AND order_revision = ? AND state = 'active' LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.order_id, params.order_revision]);

  return res ? mapArrayToReadActiveOrderPreviewResult(res) : null;
}

function mapArrayToReadActiveOrderPreviewResult(data: any) {
  const result: ReadActiveOrderPreviewResult = {
    id: data[0],
    snapshot_hash: data[1],
  };
  return result;
}
