import type { Database } from "better-sqlite3";

export type SelectChatParams = {
  user_id: number;
};

export type SelectChatResult = {
  id: number;
  user_id: number;
  local_day: string;
  definition: string | null;
  history_from: number;
  progress: string | null;
  history: string;
  card: string | null;
  card_revision: number;
  remote_address: string | null;
};

export function selectChat(
  db: Database,
  params: SelectChatParams,
): SelectChatResult | null {
  const sql = `
	SELECT * FROM agent_chats WHERE user_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id]);

  return res ? mapArrayToSelectChatResult(res) : null;
}

function mapArrayToSelectChatResult(data: any) {
  const result: SelectChatResult = {
    id: data[0],
    user_id: data[1],
    local_day: data[2],
    definition: data[3],
    history_from: data[4],
    progress: data[5],
    history: data[6],
    card: data[7],
    card_revision: data[8],
    remote_address: data[9],
  };
  return result;
}
