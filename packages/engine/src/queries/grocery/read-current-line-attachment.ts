import type { Database } from "better-sqlite3";

export type ReadCurrentLineAttachmentParams = {
  line_id: number;
  line_revision_seen: number;
  generation: number;
  restore_nonce: string;
};

export type ReadCurrentLineAttachmentResult = {
  id: number;
};

export function readCurrentLineAttachment(
  db: Database,
  params: ReadCurrentLineAttachmentParams,
): ReadCurrentLineAttachmentResult | null {
  const sql = `
	SELECT id FROM grocery_line_attachments
	WHERE line_id = ? AND line_revision_seen = ?
	  AND generation = ? AND restore_nonce = ? LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.line_id,
      params.line_revision_seen,
      params.generation,
      params.restore_nonce,
    ]);

  return res ? mapArrayToReadCurrentLineAttachmentResult(res) : null;
}

function mapArrayToReadCurrentLineAttachmentResult(data: any) {
  const result: ReadCurrentLineAttachmentResult = {
    id: data[0],
  };
  return result;
}
