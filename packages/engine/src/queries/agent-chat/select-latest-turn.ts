import type { Database } from "better-sqlite3";

export type SelectLatestTurnParams = {
  chat_id: number;
};

export type SelectLatestTurnResult = {
  id: number;
  state: string;
  result: string | null;
  progress: string | null;
  card_revision: number;
};

export function selectLatestTurn(
  db: Database,
  params: SelectLatestTurnParams,
): SelectLatestTurnResult | null {
  const sql = `
	SELECT id, state, result, progress, card_revision FROM agent_chat_turns WHERE chat_id = ? ORDER BY id DESC LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.chat_id]);

  return res ? mapArrayToSelectLatestTurnResult(res) : null;
}

function mapArrayToSelectLatestTurnResult(data: any) {
  const result: SelectLatestTurnResult = {
    id: data[0],
    state: data[1],
    result: data[2],
    progress: data[3],
    card_revision: data[4],
  };
  return result;
}
