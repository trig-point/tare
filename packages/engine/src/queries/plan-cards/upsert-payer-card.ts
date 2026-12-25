import type { Database } from "better-sqlite3";

export type UpsertPayerCardParams = {
  user_id: number | null;
  payer_key: string;
  card_id: string;
};

export type UpsertPayerCardResult = {
  changes: number;
  lastInsertRowid: number;
};

export function upsertPayerCard(
  db: Database,
  params: UpsertPayerCardParams,
): UpsertPayerCardResult {
  const sql = `
	INSERT INTO plan_payer_cards (user_id, payer_key, card_id)
	VALUES (?, ?, ?)
	ON CONFLICT (user_id, payer_key) DO UPDATE SET card_id = excluded.card_id, asked = 0
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.payer_key,
      params.card_id,
    ]) as UpsertPayerCardResult;
}
