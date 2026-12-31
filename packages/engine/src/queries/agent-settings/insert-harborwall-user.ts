import type { Database } from "better-sqlite3";

export type InsertHarborwallUserParams = {
  user_id: number | null;
  app_user_id: string;
};

export type InsertHarborwallUserResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertHarborwallUser(
  db: Database,
  params: InsertHarborwallUserParams,
): InsertHarborwallUserResult {
  const sql = `
	INSERT OR IGNORE INTO agent_harborwall_users (user_id, app_user_id) VALUES (?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.app_user_id]) as InsertHarborwallUserResult;
}
