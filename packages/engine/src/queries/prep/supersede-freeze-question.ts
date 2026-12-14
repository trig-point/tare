import type { Database } from "better-sqlite3";

export type SupersedeFreezeQuestionData = {
  now: string | null;
};

export type SupersedeFreezeQuestionParams = {
  user_id: number;
  id: number;
};

export type SupersedeFreezeQuestionResult = {
  id: number;
};

export function supersedeFreezeQuestion(
  db: Database,
  data: SupersedeFreezeQuestionData,
  params: SupersedeFreezeQuestionParams,
): SupersedeFreezeQuestionResult[] {
  const sql = `
	UPDATE questions SET status = 'answered', answer = NULL, answered_at = ?
	WHERE user_id = ? AND id = ? AND kind = 'freeze_container' AND status = 'open'
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.user_id, params.id]);

  return rows.map((data) => mapArrayToSupersedeFreezeQuestionResult(data));
}

function mapArrayToSupersedeFreezeQuestionResult(data: any) {
  const result: SupersedeFreezeQuestionResult = {
    id: data[0],
  };
  return result;
}
