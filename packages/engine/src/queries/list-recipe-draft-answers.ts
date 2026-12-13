import type { Database } from "better-sqlite3";

export type ListRecipeDraftAnswersParams = {
  user_id: number;
  limit: number;
};

export type ListRecipeDraftAnswersResult = {
  answer: string | null;
};

export function listRecipeDraftAnswers(
  db: Database,
  params: ListRecipeDraftAnswersParams,
): ListRecipeDraftAnswersResult[] {
  const sql = `
	SELECT question.answer
	FROM questions question
	WHERE question.user_id = ? AND question.kind = 'recipe_draft'
	  AND question.status = 'answered' AND question.answer IS NOT NULL
	  AND (
	    json_extract(question.answer, '$.action') = 'change'
	    OR NOT EXISTS (
	      SELECT 1 FROM questions earlier
	      WHERE earlier.user_id = question.user_id
	        AND earlier.subject_ref = question.subject_ref
	        AND earlier.id < question.id
	        AND (
	          (earlier.kind = 'recipe_draft' AND earlier.answer IS NOT NULL)
	          OR earlier.kind = 'recipe_joined'
	        )
	    )
	  )
	ORDER BY question.answered_at DESC, question.id DESC
	LIMIT ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.limit]);

  return rows.map((data) => mapArrayToListRecipeDraftAnswersResult(data));
}

function mapArrayToListRecipeDraftAnswersResult(data: any) {
  const result: ListRecipeDraftAnswersResult = {
    answer: data[0],
  };
  return result;
}
