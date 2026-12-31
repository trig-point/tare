import type { Database } from "better-sqlite3";

export type ReadChatByIdParams = {
  id: number;
};

export type ReadChatByIdResult = {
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

export function readChatById(
  db: Database,
  params: ReadChatByIdParams,
): ReadChatByIdResult | null {
  const sql = `
	SELECT * FROM agent_chats WHERE id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.id]);

  return res ? mapArrayToReadChatByIdResult(res) : null;
}

function mapArrayToReadChatByIdResult(data: any) {
  const result: ReadChatByIdResult = {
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
