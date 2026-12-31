import type { Database } from "better-sqlite3";

export type MarkSettlingParams = {
  id: number;
};

export type MarkSettlingResult = {
  changes: number;
};

export function markSettling(
  db: Database,
  params: MarkSettlingParams,
): MarkSettlingResult {
  const sql = `
	UPDATE agent_chat_turns SET state = 'settling' WHERE id = ? AND state = 'running';
	
	`;
  return db.prepare(sql).run([params.id]) as MarkSettlingResult;
}
