import type { Database } from "better-sqlite3";

export type SaveStagedSetupParams = {
  line_id: number;
  input: string;
  input_hash: string;
  order_revision_seen: number;
  generation: number;
  restore_nonce: string;
  created_at: string;
};

export type SaveStagedSetupResult = {
  changes: number;
  lastInsertRowid: number;
};

export function saveStagedSetup(
  db: Database,
  params: SaveStagedSetupParams,
): SaveStagedSetupResult {
  const sql = `
	INSERT INTO grocery_staged_setups (line_id, input, input_hash, order_revision_seen, generation, restore_nonce, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT (line_id) DO UPDATE SET input = excluded.input, input_hash = excluded.input_hash,
	  order_revision_seen = excluded.order_revision_seen, generation = excluded.generation,
	  restore_nonce = excluded.restore_nonce, created_at = excluded.created_at;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.line_id,
      params.input,
      params.input_hash,
      params.order_revision_seen,
      params.generation,
      params.restore_nonce,
      params.created_at,
    ]) as SaveStagedSetupResult;
}
