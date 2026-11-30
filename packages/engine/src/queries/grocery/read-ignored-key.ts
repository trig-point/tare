import type { Database } from "better-sqlite3";

export type ReadIgnoredKeyParams = {
  user_id: number;
  mapping_key: string;
};

export type ReadIgnoredKeyResult = {
  generation: number;
  restore_nonce: string;
};

export function readIgnoredKey(
  db: Database,
  params: ReadIgnoredKeyParams,
): ReadIgnoredKeyResult | null {
  const sql = `
	SELECT generation, restore_nonce FROM grocery_ignored_keys
	WHERE user_id = ? AND mapping_key = ?;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.mapping_key]);

  return res ? mapArrayToReadIgnoredKeyResult(res) : null;
}

function mapArrayToReadIgnoredKeyResult(data: any) {
  const result: ReadIgnoredKeyResult = {
    generation: data[0],
    restore_nonce: data[1],
  };
  return result;
}
