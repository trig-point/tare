import type { Database } from "better-sqlite3";

export type ListUnfinishedTurnsResult = {
  id: number;
  chat_id: number;
  user_id: number;
  definition: string | null;
  history: string;
  progress: string | null;
  chat_progress: string | null;
  card_revision: number;
};

export function listUnfinishedTurns(db: Database): ListUnfinishedTurnsResult[] {
  const sql = `
	SELECT turns.id, chats.id AS chat_id, chats.user_id, chats.definition, chats.history, turns.progress, chats.progress AS chat_progress, turns.card_revision
	FROM agent_chat_turns turns JOIN agent_chats chats ON chats.id = turns.chat_id
	WHERE turns.state IN ('running', 'settling');
	
	`;
  const rows = db.prepare(sql).raw(true).all();

  return rows.map((data) => mapArrayToListUnfinishedTurnsResult(data));
}

function mapArrayToListUnfinishedTurnsResult(data: any) {
  const result: ListUnfinishedTurnsResult = {
    id: data[0],
    chat_id: data[1],
    user_id: data[2],
    definition: data[3],
    history: data[4],
    progress: data[5],
    chat_progress: data[6],
    card_revision: data[7],
  };
  return result;
}
