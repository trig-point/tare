import type { Database } from "better-sqlite3";

export type DeletePayerCardParams = {
  user_id: number;
  payer_key: string;
};

export type DeletePayerCardResult = {
  changes: number;
};

export function deletePayerCard(
  db: Database,
  params: DeletePayerCardParams,
): DeletePayerCardResult {
  const sql = `
	DELETE FROM plan_payer_cards WHERE user_id = ? AND payer_key = ?
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.payer_key]) as DeletePayerCardResult;
}
