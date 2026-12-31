import type { Database } from "better-sqlite3";

export type UpdateChatProgressData = {
  progress: string | null;
};

export type UpdateChatProgressParams = {
  id: number;
};

export type UpdateChatProgressResult = {
  changes: number;
};

export function updateChatProgress(
  db: Database,
  data: UpdateChatProgressData,
  params: UpdateChatProgressParams,
): UpdateChatProgressResult {
  const sql = `
	UPDATE agent_chats SET progress = ? WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([data.progress, params.id]) as UpdateChatProgressResult;
}
