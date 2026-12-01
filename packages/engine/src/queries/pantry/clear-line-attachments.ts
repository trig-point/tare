import type { Database } from "better-sqlite3";

export type ClearLineAttachmentsResult = {
  changes: number;
};

export function clearLineAttachments(db: Database): ClearLineAttachmentsResult {
  const sql = `
	DELETE FROM grocery_line_attachments;
	
	`;
  return db.prepare(sql).run() as ClearLineAttachmentsResult;
}
