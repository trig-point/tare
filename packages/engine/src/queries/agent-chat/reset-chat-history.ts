import type { Database } from "better-sqlite3";

export type ResetChatHistoryData = {
  history_from: number;
  local_day: string;
  definition: string | null;
  history: string;
};

export type ResetChatHistoryParams = {
  id: number;
};

export type ResetChatHistoryResult = {
  changes: number;
};

export function resetChatHistory(
  db: Database,
  data: ResetChatHistoryData,
  params: ResetChatHistoryParams,
): ResetChatHistoryResult {
  const sql = `
	UPDATE agent_chats SET history_from = ?, local_day = ?,
	  definition = ?, history = ?
	WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.history_from,
      data.local_day,
      data.definition,
      data.history,
      params.id,
    ]) as ResetChatHistoryResult;
}
