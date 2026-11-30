import type { Database } from "better-sqlite3";

export type ClearIgnoredKeysResult = {
  changes: number;
};

export function clearIgnoredKeys(db: Database): ClearIgnoredKeysResult {
  const sql = `
	DELETE FROM grocery_ignored_keys;
	
	`;
  return db.prepare(sql).run() as ClearIgnoredKeysResult;
}
