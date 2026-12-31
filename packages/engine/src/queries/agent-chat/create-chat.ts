import type { Database } from "better-sqlite3";

export type CreateChatParams = {
  user_id: number;
  local_day: string;
  definition: string | null;
  history: string;
};

export type CreateChatResult = {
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

export function createChat(
  db: Database,
  params: CreateChatParams,
): CreateChatResult | null {
  const sql = `
	INSERT INTO agent_chats (user_id, local_day, definition, history)
	VALUES (?, ?, ?, ?)
	RETURNING *;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.local_day, params.definition, params.history]);

  return res ? mapArrayToCreateChatResult(res) : null;
}

function mapArrayToCreateChatResult(data: any) {
  const result: CreateChatResult = {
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
