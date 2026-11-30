import type { Database } from "better-sqlite3";

export type StampRestoreTimeData = {
  now: string | null;
};

export type StampRestoreTimeResult = {
  changes: number;
};

export function stampRestoreTime(
  db: Database,
  data: StampRestoreTimeData,
): StampRestoreTimeResult {
  const sql = `
	UPDATE grocery_restore_nonce SET restored_at = ? WHERE EXISTS (SELECT 1 FROM pantry_backup_marker);
	
	`;
  return db.prepare(sql).run([data.now]) as StampRestoreTimeResult;
}
