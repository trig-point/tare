import type { Database } from "better-sqlite3";

export type ListExpiredChatsParams = {
  cutoff: string;
};

export type ListExpiredChatsResult = {
  id: number;
};

export function listExpiredChats(
  db: Database,
  params: ListExpiredChatsParams,
): ListExpiredChatsResult[] {
  const sql = `
	SELECT chats.id FROM agent_chats chats
	WHERE chats.updated_at <= ? AND NOT EXISTS (
	  SELECT 1 FROM agent_chat_turns turns WHERE turns.chat_id = chats.id
	    AND turns.state IN ('running', 'settling')
	);
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.cutoff]);

  return rows.map((data) => mapArrayToListExpiredChatsResult(data));
}

function mapArrayToListExpiredChatsResult(data: any) {
  const result: ListExpiredChatsResult = {
    id: data[0],
  };
  return result;
}
