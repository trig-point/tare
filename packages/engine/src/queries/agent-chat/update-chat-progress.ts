import type { Database } from "better-sqlite3";

export type UpdateChatProgressData = {
  progress: string | null;
  updated_at: string;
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
	UPDATE agent_chats SET progress = ?, updated_at = ? WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.progress,
      data.updated_at,
      params.id,
    ]) as UpdateChatProgressResult;
}
