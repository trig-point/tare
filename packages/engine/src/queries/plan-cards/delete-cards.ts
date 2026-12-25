import type { Database } from "better-sqlite3";

export type DeleteCardsParams = {
  user_id: number;
};

export type DeleteCardsResult = {
  changes: number;
};

export function deleteCards(
  db: Database,
  params: DeleteCardsParams,
): DeleteCardsResult {
  const sql = `
	DELETE FROM plan_cards WHERE user_id = ?
	
	`;
  return db.prepare(sql).run([params.user_id]) as DeleteCardsResult;
}
