import type { Database } from "better-sqlite3";

export type DeleteLineAttachmentParams = {
  line_id: number;
};

export type DeleteLineAttachmentResult = {
  changes: number;
};

export function deleteLineAttachment(
  db: Database,
  params: DeleteLineAttachmentParams,
): DeleteLineAttachmentResult {
  const sql = `
	DELETE FROM grocery_line_attachments WHERE line_id = ?;
	
	`;
  return db.prepare(sql).run([params.line_id]) as DeleteLineAttachmentResult;
}
