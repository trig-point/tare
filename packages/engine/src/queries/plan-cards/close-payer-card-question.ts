import type { Database } from "better-sqlite3";

export type ClosePayerCardQuestionData = {
  now: string | null;
};

export type ClosePayerCardQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type ClosePayerCardQuestionResult = {
  changes: number;
};

export function closePayerCardQuestion(
  db: Database,
  data: ClosePayerCardQuestionData,
  params: ClosePayerCardQuestionParams,
): ClosePayerCardQuestionResult {
  const sql = `
	UPDATE questions SET status = 'answered', answer = NULL, answered_at = ?
	WHERE user_id = ? AND subject_ref = ? AND kind = 'payer_card_missing' AND status = 'open'
	
	`;
  return db
    .prepare(sql)
    .run([
      data.now,
      params.user_id,
      params.subject_ref,
    ]) as ClosePayerCardQuestionResult;
}
