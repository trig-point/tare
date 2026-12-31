import type { Database } from "better-sqlite3";

export type ReadAgentSettingsParams = {
  user_id: number;
};

export type ReadAgentSettingsResult = {
  address: string;
  model: string;
  api_key_envelope: string | null;
};

export function readAgentSettings(
  db: Database,
  params: ReadAgentSettingsParams,
): ReadAgentSettingsResult | null {
  const sql = `
	SELECT address, model, api_key_envelope FROM agent_settings WHERE user_id = ?;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id]);

  return res ? mapArrayToReadAgentSettingsResult(res) : null;
}

function mapArrayToReadAgentSettingsResult(data: any) {
  const result: ReadAgentSettingsResult = {
    address: data[0],
    model: data[1],
    api_key_envelope: data[2],
  };
  return result;
}
