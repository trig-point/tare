import type { Database } from "better-sqlite3";

export type SelectUnansweredRecipeJoinedParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectUnansweredRecipeJoinedResult = {
  id: number;
};

export function selectUnansweredRecipeJoined(
  db: Database,
  params: SelectUnansweredRecipeJoinedParams,
): SelectUnansweredRecipeJoinedResult | null {
  const sql = `
	SELECT joined.id
	FROM questions joined
	WHERE joined.user_id = ? AND joined.subject_ref = ?
	  AND joined.kind = 'recipe_joined' AND joined.status = 'answered' AND joined.answer IS NULL
	  AND NOT EXISTS (
	    SELECT 1 FROM questions later
	    WHERE later.user_id = joined.user_id AND later.subject_ref = joined.subject_ref
	      AND later.kind = 'recipe_draft' AND later.id > joined.id
	  )
	LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectUnansweredRecipeJoinedResult(res) : null;
}

function mapArrayToSelectUnansweredRecipeJoinedResult(data: any) {
  const result: SelectUnansweredRecipeJoinedResult = {
    id: data[0],
  };
  return result;
}
