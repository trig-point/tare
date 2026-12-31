import type { Database } from "better-sqlite3";

export type ReadAgentSettingsParams = {
  user_id: number;
};

export type ReadAgentSettingsResult = {
  driver: string;
  address: string;
  model: string;
  api_key_envelope: string | null;
  access_id_envelope: string | null;
  access_secret_envelope: string | null;
};

export function readAgentSettings(
  db: Database,
  params: ReadAgentSettingsParams,
): ReadAgentSettingsResult | null {
  const sql = `
	SELECT driver, address, model, api_key_envelope, access_id_envelope, access_secret_envelope
	FROM agent_settings WHERE user_id = ?;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id]);

  return res ? mapArrayToReadAgentSettingsResult(res) : null;
}

function mapArrayToReadAgentSettingsResult(data: any) {
  const result: ReadAgentSettingsResult = {
    driver: data[0],
    address: data[1],
    model: data[2],
    api_key_envelope: data[3],
    access_id_envelope: data[4],
    access_secret_envelope: data[5],
  };
  return result;
}
