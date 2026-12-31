import type { Database } from "better-sqlite3";

export type DeleteExpiredMessagesParams = {
  cutoff: string;
};

export type DeleteExpiredMessagesResult = {
  id: number;
  chat_id: number;
};

export function deleteExpiredMessages(
  db: Database,
  params: DeleteExpiredMessagesParams,
): DeleteExpiredMessagesResult[] {
  const sql = `
	DELETE FROM agent_chat_messages
	WHERE created_at < ? AND NOT EXISTS (
	  SELECT 1 FROM agent_chat_turns turns WHERE turns.chat_id = agent_chat_messages.chat_id
	    AND turns.state IN ('running', 'settling')
	)
	RETURNING id, chat_id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.cutoff]);

  return rows.map((data) => mapArrayToDeleteExpiredMessagesResult(data));
}

function mapArrayToDeleteExpiredMessagesResult(data: any) {
  const result: DeleteExpiredMessagesResult = {
    id: data[0],
    chat_id: data[1],
  };
  return result;
}
