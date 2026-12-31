import type { Database } from "better-sqlite3";

export type ReadBackupMarkerResult = {
  id: number;
};

export function readBackupMarker(db: Database): ReadBackupMarkerResult | null {
  const sql = `
	SELECT id FROM pantry_backup_marker WHERE id = 1 LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get();

  return res ? mapArrayToReadBackupMarkerResult(res) : null;
}

function mapArrayToReadBackupMarkerResult(data: any) {
  const result: ReadBackupMarkerResult = {
    id: data[0],
  };
  return result;
}
