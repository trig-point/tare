import type { Database } from "better-sqlite3";

export type SaveAgentSettingsParams = {
  user_id: number | null;
  address: string;
  model: string;
  api_key_envelope: string | null;
};

export type SaveAgentSettingsResult = {
  changes: number;
  lastInsertRowid: number;
};

export function saveAgentSettings(
  db: Database,
  params: SaveAgentSettingsParams,
): SaveAgentSettingsResult {
  const sql = `
	INSERT INTO agent_settings (user_id, driver, address, model, api_key_envelope)
	VALUES (?, 'own_key', ?, ?, ?)
	ON CONFLICT (user_id) DO UPDATE SET
	  address = excluded.address,
	  model = excluded.model,
	  api_key_envelope = CASE
	    WHEN agent_settings.address = ?
	      THEN coalesce(?, agent_settings.api_key_envelope)
	    ELSE ?
	  END;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.address,
      params.model,
      params.api_key_envelope,
      params.address,
      params.api_key_envelope,
      params.api_key_envelope,
    ]) as SaveAgentSettingsResult;
}
