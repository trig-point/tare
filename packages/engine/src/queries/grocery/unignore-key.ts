import type { Database } from "better-sqlite3";

export type UnignoreKeyParams = {
  user_id: number;
  mapping_key: string;
};

export type UnignoreKeyResult = {
  changes: number;
};

export function unignoreKey(
  db: Database,
  params: UnignoreKeyParams,
): UnignoreKeyResult {
  const sql = `
	DELETE FROM grocery_ignored_keys WHERE user_id = ? AND mapping_key = ?;
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.mapping_key]) as UnignoreKeyResult;
}
