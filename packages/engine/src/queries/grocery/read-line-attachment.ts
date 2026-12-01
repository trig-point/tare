import type { Database } from "better-sqlite3";

export type ReadLineAttachmentParams = {
  line_id: number;
};

export type ReadLineAttachmentResult = {
  id: number;
  line_id: number;
  setup_id: number;
  setup_hash: string;
  line_revision_seen: number;
  stock_per_unit_micros: number;
  shelf_life_days: number | null;
  generation: number;
  restore_nonce: string;
  created_at: string;
  unit_id: number | null;
  location_id: number | null;
  product_id: number | null;
  food_id: number | null;
};

export function readLineAttachment(
  db: Database,
  params: ReadLineAttachmentParams,
): ReadLineAttachmentResult | null {
  const sql = `
	SELECT * FROM grocery_line_attachments WHERE line_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.line_id]);

  return res ? mapArrayToReadLineAttachmentResult(res) : null;
}

function mapArrayToReadLineAttachmentResult(data: any) {
  const result: ReadLineAttachmentResult = {
    id: data[0],
    line_id: data[1],
    setup_id: data[2],
    setup_hash: data[3],
    line_revision_seen: data[4],
    stock_per_unit_micros: data[5],
    shelf_life_days: data[6],
    generation: data[7],
    restore_nonce: data[8],
    created_at: data[9],
    unit_id: data[10],
    location_id: data[11],
    product_id: data[12],
    food_id: data[13],
  };
  return result;
}
