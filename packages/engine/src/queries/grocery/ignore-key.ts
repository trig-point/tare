import type { Database } from "better-sqlite3";

export type IgnoreKeyParams = {
  user_id: number | null;
  mapping_key: string;
  generation: number;
  restore_nonce: string;
  created_at: string;
};

export type IgnoreKeyResult = {
  changes: number;
  lastInsertRowid: number;
};

export function ignoreKey(
  db: Database,
  params: IgnoreKeyParams,
): IgnoreKeyResult {
  const sql = `
	INSERT INTO grocery_ignored_keys (user_id, mapping_key, generation, restore_nonce, created_at)
	VALUES (?, ?, ?, ?, ?)
	ON CONFLICT (user_id, mapping_key) DO UPDATE SET
	  generation = excluded.generation,
	  restore_nonce = excluded.restore_nonce,
	  created_at = excluded.created_at
	WHERE generation <> excluded.generation OR restore_nonce <> excluded.restore_nonce;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.mapping_key,
      params.generation,
      params.restore_nonce,
      params.created_at,
    ]) as IgnoreKeyResult;
}
