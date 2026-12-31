import type { Database } from "better-sqlite3";

export type UpdateCardData = {
  card: string | null;
  card_revision: number;
};

export type UpdateCardParams = {
  id: number;
  previous_revision: number;
};

export type UpdateCardResult = {
  changes: number;
};

export function updateCard(
  db: Database,
  data: UpdateCardData,
  params: UpdateCardParams,
): UpdateCardResult {
  const sql = `
	UPDATE agent_chats SET card = ?, card_revision = ?
	WHERE id = ? AND card_revision = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.card,
      data.card_revision,
      params.id,
      params.previous_revision,
    ]) as UpdateCardResult;
}
