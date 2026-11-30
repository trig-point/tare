import type { Database } from "better-sqlite3";

export type ClearMappingsResult = {
  changes: number;
};

export function clearMappings(db: Database): ClearMappingsResult {
  const sql = `
	DELETE FROM grocery_mappings;
	
	`;
  return db.prepare(sql).run() as ClearMappingsResult;
}
