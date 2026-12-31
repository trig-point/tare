import type { Database } from "better-sqlite3";

export type FinishTurnData = {
  result: string | null;
};

export type FinishTurnParams = {
  id: number;
};

export type FinishTurnResult = {
  changes: number;
};

export function finishTurn(
  db: Database,
  data: FinishTurnData,
  params: FinishTurnParams,
): FinishTurnResult {
  const sql = `
	UPDATE agent_chat_turns SET state = 'finished', progress = NULL, result = ?
	WHERE id = ? AND state IN ('running', 'settling');
	
	`;
  return db.prepare(sql).run([data.result, params.id]) as FinishTurnResult;
}
