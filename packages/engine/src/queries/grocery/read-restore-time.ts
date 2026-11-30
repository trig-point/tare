import type { Database } from "better-sqlite3";

export type ReadRestoreTimeResult = {
  restored_at: string | null;
};

export function readRestoreTime(db: Database): ReadRestoreTimeResult | null {
  const sql = `
	SELECT restored_at FROM grocery_restore_nonce WHERE id = 1;
	
	`;
  const res = db.prepare(sql).raw(true).get();

  return res ? mapArrayToReadRestoreTimeResult(res) : null;
}

function mapArrayToReadRestoreTimeResult(data: any) {
  const result: ReadRestoreTimeResult = {
    restored_at: data[0],
  };
  return result;
}
