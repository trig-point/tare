import type { Database } from "better-sqlite3";

export type SetPayerCardAskedData = {
  asked: number;
};

export type SetPayerCardAskedParams = {
  user_id: number;
  payer_key: string;
};

export type SetPayerCardAskedResult = {
  changes: number;
};

export function setPayerCardAsked(
  db: Database,
  data: SetPayerCardAskedData,
  params: SetPayerCardAskedParams,
): SetPayerCardAskedResult {
  const sql = `
	UPDATE plan_payer_cards SET asked = ? WHERE user_id = ? AND payer_key = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.asked,
      params.user_id,
      params.payer_key,
    ]) as SetPayerCardAskedResult;
}
