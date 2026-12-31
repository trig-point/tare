import type { Database } from "better-sqlite3";

export type InsertTurnParams = {
  id: number | null;
  chat_id: number;
  client_message_id: string;
  card_revision: number;
};

export type InsertTurnResult = {
  id: number;
  state: string;
  result: string | null;
};

export function insertTurn(
  db: Database,
  params: InsertTurnParams,
): InsertTurnResult | null {
  const sql = `
	INSERT INTO agent_chat_turns (id, chat_id, client_message_id, state, card_revision)
	VALUES (?, ?, ?, 'running', ?)
	RETURNING id, state, result;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.id,
      params.chat_id,
      params.client_message_id,
      params.card_revision,
    ]);

  return res ? mapArrayToInsertTurnResult(res) : null;
}

function mapArrayToInsertTurnResult(data: any) {
  const result: InsertTurnResult = {
    id: data[0],
    state: data[1],
    result: data[2],
  };
  return result;
}
