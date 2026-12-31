import type { Database } from "better-sqlite3";

export type AdvanceChatHistoryData = {
  through_id: number;
};

export type AdvanceChatHistoryParams = {
  id: number;
};

export type AdvanceChatHistoryResult = {
  changes: number;
};

export function advanceChatHistory(
  db: Database,
  data: AdvanceChatHistoryData,
  params: AdvanceChatHistoryParams,
): AdvanceChatHistoryResult {
  const sql = `
	UPDATE agent_chats
	SET history_from = MAX(history_from, MIN(?, COALESCE((
	  SELECT MIN(messages.id) - 1 FROM agent_chat_messages messages
	  WHERE messages.chat_id = agent_chats.id AND messages.id > agent_chats.history_from
	), ?)))
	WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.through_id,
      data.through_id,
      params.id,
    ]) as AdvanceChatHistoryResult;
}
