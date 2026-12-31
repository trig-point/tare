import type { Database } from "better-sqlite3";

export type SaveAgentSettingsParams = {
  user_id: number | null;
  driver: string;
  address: string;
  model: string;
  api_key_envelope: string | null;
  access_id_envelope: string | null;
  access_secret_envelope: string | null;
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
	INSERT INTO agent_settings
	  (user_id, driver, address, model, api_key_envelope, access_id_envelope, access_secret_envelope)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT (user_id) DO UPDATE SET
	  driver = excluded.driver,
	  address = excluded.address,
	  model = excluded.model,
	  api_key_envelope = excluded.api_key_envelope,
	  access_id_envelope = excluded.access_id_envelope,
	  access_secret_envelope = excluded.access_secret_envelope;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.driver,
      params.address,
      params.model,
      params.api_key_envelope,
      params.access_id_envelope,
      params.access_secret_envelope,
    ]) as SaveAgentSettingsResult;
}
