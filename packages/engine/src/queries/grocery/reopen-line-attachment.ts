import type { Database } from "better-sqlite3";

export type ReopenLineAttachmentData = {
  reopened_revision: number;
  unit_id: number | null;
  location_id: number | null;
  product_id: number | null;
  food_id: number | null;
};

export type ReopenLineAttachmentParams = {
  line_id: number;
  attached_revision: number;
  generation: number;
  restore_nonce: string;
};

export type ReopenLineAttachmentResult = {
  changes: number;
};

export function reopenLineAttachment(
  db: Database,
  data: ReopenLineAttachmentData,
  params: ReopenLineAttachmentParams,
): ReopenLineAttachmentResult {
  const sql = `
	UPDATE grocery_line_attachments
	SET line_revision_seen = ?,
	    unit_id = coalesce(?, unit_id),
	    location_id = coalesce(?, location_id),
	    product_id = coalesce(?, product_id),
	    food_id = coalesce(?, food_id)
	WHERE line_id = ? AND line_revision_seen = ?
	  AND generation = ? AND restore_nonce = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.reopened_revision,
      data.unit_id,
      data.location_id,
      data.product_id,
      data.food_id,
      params.line_id,
      params.attached_revision,
      params.generation,
      params.restore_nonce,
    ]) as ReopenLineAttachmentResult;
}
