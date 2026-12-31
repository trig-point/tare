import type { Database } from "better-sqlite3";

export type ListEmptyChatsResult = {
  id: number;
  card: string | null;
};

export function listEmptyChats(db: Database): ListEmptyChatsResult[] {
  const sql = `
	SELECT chats.id, chats.card FROM agent_chats chats
	WHERE NOT EXISTS (SELECT 1 FROM agent_chat_messages messages WHERE messages.chat_id = chats.id);
	
	`;
  const rows = db.prepare(sql).raw(true).all();

  return rows.map((data) => mapArrayToListEmptyChatsResult(data));
}

function mapArrayToListEmptyChatsResult(data: any) {
  const result: ListEmptyChatsResult = {
    id: data[0],
    card: data[1],
  };
  return result;
}
