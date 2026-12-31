import type { Database } from "better-sqlite3";

export type CreateChatParams = {
  user_id: number;
  local_day: string;
  definition: string | null;
  updated_at: string;
};

export type CreateChatResult = {
  id: number;
  user_id: number;
  local_day: string;
  definition: string | null;
  history_from: number;
  progress: string | null;
  updated_at: string;
};

export function createChat(
  db: Database,
  params: CreateChatParams,
): CreateChatResult | null {
  const sql = `
	INSERT INTO agent_chats (user_id, local_day, definition, updated_at)
	VALUES (?, ?, ?, ?)
	RETURNING *;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.local_day,
      params.definition,
      params.updated_at,
    ]);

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
    updated_at: data[6],
  };
  return result;
}
