import type { Database } from "better-sqlite3";

export type ArchivePlanPayerData = {
  archived_at: string | null;
};

export type ArchivePlanPayerParams = {
  user_id: number;
  id: number;
};

export type ArchivePlanPayerResult = {
  changes: number;
};

export function archivePlanPayer(
  db: Database,
  data: ArchivePlanPayerData,
  params: ArchivePlanPayerParams,
): ArchivePlanPayerResult {
  const sql = `
	UPDATE plan_payers SET archived_at = ? WHERE user_id = ? AND id = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.archived_at,
      params.user_id,
      params.id,
    ]) as ArchivePlanPayerResult;
}
