import type { Database } from "better-sqlite3";

export type InsertLineAttachmentParams = {
  line_id: number;
  setup_id: number;
  setup_hash: string;
  line_revision_seen: number;
  stock_per_unit_micros: number;
  shelf_life_days: number | null;
  generation: number;
  restore_nonce: string;
  created_at: string;
};

export type InsertLineAttachmentResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertLineAttachment(
  db: Database,
  params: InsertLineAttachmentParams,
): InsertLineAttachmentResult {
  const sql = `
	INSERT INTO grocery_line_attachments (line_id, setup_id, setup_hash, line_revision_seen,
	  stock_per_unit_micros, shelf_life_days, generation, restore_nonce, created_at)
	VALUES (?, ?, ?, ?,
	  ?, ?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.line_id,
      params.setup_id,
      params.setup_hash,
      params.line_revision_seen,
      params.stock_per_unit_micros,
      params.shelf_life_days,
      params.generation,
      params.restore_nonce,
      params.created_at,
    ]) as InsertLineAttachmentResult;
}
