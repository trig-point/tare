import type { Database } from "better-sqlite3";

export type ConsumeOrderPreviewParams = {
  id: number;
};

export type ConsumeOrderPreviewResult = {
  id: number;
};

export function consumeOrderPreview(
  db: Database,
  params: ConsumeOrderPreviewParams,
): ConsumeOrderPreviewResult[] {
  const sql = `
	UPDATE grocery_order_previews SET state = 'consumed'
	WHERE id = ? AND state = 'active' RETURNING id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.id]);

  return rows.map((data) => mapArrayToConsumeOrderPreviewResult(data));
}

function mapArrayToConsumeOrderPreviewResult(data: any) {
  const result: ConsumeOrderPreviewResult = {
    id: data[0],
  };
  return result;
}
