import type { Database } from "better-sqlite3";

export type SetAutoOrderParams = {
  user_id: number | null;
  auto_order: number;
};

export type SetAutoOrderResult = {
  changes: number;
  lastInsertRowid: number;
};

export function setAutoOrder(
  db: Database,
  params: SetAutoOrderParams,
): SetAutoOrderResult {
  const sql = `
	INSERT INTO plan_settings (user_id, auto_order) VALUES (?, ?)
	ON CONFLICT (user_id) DO UPDATE SET auto_order = excluded.auto_order
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.auto_order]) as SetAutoOrderResult;
}
