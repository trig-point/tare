import type { Database } from "better-sqlite3";

export type InsertCardParams = {
  user_id: number | null;
  card_id: string;
  brand: string;
  last_four: string;
};

export type InsertCardResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertCard(
  db: Database,
  params: InsertCardParams,
): InsertCardResult {
  const sql = `
	INSERT INTO plan_cards (user_id, card_id, brand, last_four)
	VALUES (?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.card_id,
      params.brand,
      params.last_four,
    ]) as InsertCardResult;
}
