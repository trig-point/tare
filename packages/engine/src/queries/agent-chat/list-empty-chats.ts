import type { Database } from "better-sqlite3";

export type ListEmptyChatsResult = {
  id: number;
};

export function listEmptyChats(db: Database): ListEmptyChatsResult[] {
  const sql = `
	SELECT chats.id FROM agent_chats chats
	WHERE NOT EXISTS (SELECT 1 FROM agent_chat_messages messages WHERE messages.chat_id = chats.id);
	
	`;
  const rows = db.prepare(sql).raw(true).all();

  return rows.map((data) => mapArrayToListEmptyChatsResult(data));
}

function mapArrayToListEmptyChatsResult(data: any) {
  const result: ListEmptyChatsResult = {
    id: data[0],
  };
  return result;
}
