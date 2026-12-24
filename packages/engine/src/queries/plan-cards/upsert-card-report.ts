import type { Database } from "better-sqlite3";

export type UpsertCardReportParams = {
  user_id: number | null;
  reported_at: string;
};

export type UpsertCardReportResult = {
  changes: number;
  lastInsertRowid: number;
};

export function upsertCardReport(
  db: Database,
  params: UpsertCardReportParams,
): UpsertCardReportResult {
  const sql = `
	INSERT INTO plan_card_reports (user_id, reported_at)
	VALUES (?, ?)
	ON CONFLICT (user_id) DO UPDATE SET reported_at = excluded.reported_at
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.reported_at]) as UpsertCardReportResult;
}
