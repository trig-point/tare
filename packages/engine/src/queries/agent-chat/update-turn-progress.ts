import type { Database } from "better-sqlite3";

export type UpdateTurnProgressData = {
  progress: string | null;
};

export type UpdateTurnProgressParams = {
  id: number;
};

export type UpdateTurnProgressResult = {
  changes: number;
};

export function updateTurnProgress(
  db: Database,
  data: UpdateTurnProgressData,
  params: UpdateTurnProgressParams,
): UpdateTurnProgressResult {
  const sql = `
	UPDATE agent_chat_turns SET progress = ? WHERE id = ? AND state IN ('running', 'settling');
	
	`;
  return db
    .prepare(sql)
    .run([data.progress, params.id]) as UpdateTurnProgressResult;
}
