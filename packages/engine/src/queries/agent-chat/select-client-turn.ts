import type { Database } from "better-sqlite3";

export type SelectClientTurnParams = {
  chat_id: number;
  client_message_id: string;
};

export type SelectClientTurnResult = {
  id: number;
  state: string;
  result: string | null;
  content: string;
};

export function selectClientTurn(
  db: Database,
  params: SelectClientTurnParams,
): SelectClientTurnResult | null {
  const sql = `
	SELECT turns.id, turns.state, turns.result, messages.content
	FROM agent_chat_turns turns JOIN agent_chat_messages messages ON messages.id = turns.id
	WHERE turns.chat_id = ? AND turns.client_message_id = ? LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.chat_id, params.client_message_id]);

  return res ? mapArrayToSelectClientTurnResult(res) : null;
}

function mapArrayToSelectClientTurnResult(data: any) {
  const result: SelectClientTurnResult = {
    id: data[0],
    state: data[1],
    result: data[2],
    content: data[3],
  };
  return result;
}
