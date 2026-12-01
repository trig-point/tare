import type { Database } from "better-sqlite3";

export type InsertFreezeLineParams = {
  freeze_id: number | null;
  plan_number: number;
  line_id: number | null;
  line_revision: number;
};

export type InsertFreezeLineResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertFreezeLine(
  db: Database,
  params: InsertFreezeLineParams,
): InsertFreezeLineResult {
  const sql = `
	INSERT INTO grocery_freeze_lines (freeze_id, plan_number, line_id, line_revision)
	VALUES (?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.freeze_id,
      params.plan_number,
      params.line_id,
      params.line_revision,
    ]) as InsertFreezeLineResult;
}
