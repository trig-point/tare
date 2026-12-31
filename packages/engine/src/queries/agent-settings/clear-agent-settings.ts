import type { Database } from "better-sqlite3";

export type ClearAgentSettingsParams = {
  user_id: number;
};

export type ClearAgentSettingsResult = {
  changes: number;
};

export function clearAgentSettings(
  db: Database,
  params: ClearAgentSettingsParams,
): ClearAgentSettingsResult {
  const sql = `
	DELETE FROM agent_settings WHERE user_id = ?;
	
	`;
  return db.prepare(sql).run([params.user_id]) as ClearAgentSettingsResult;
}
