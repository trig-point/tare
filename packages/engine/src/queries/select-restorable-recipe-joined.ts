import type { Database } from "better-sqlite3";

export type SelectRestorableRecipeJoinedParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectRestorableRecipeJoinedResult = {
  id: number;
};

export function selectRestorableRecipeJoined(
  db: Database,
  params: SelectRestorableRecipeJoinedParams,
): SelectRestorableRecipeJoinedResult | null {
  const sql = `
	SELECT joined.id
	FROM questions joined
	WHERE joined.user_id = ? AND joined.subject_ref = ?
	  AND joined.kind = 'recipe_joined' AND joined.status = 'answered'
	  AND (joined.answer IS NULL OR json_extract(joined.answer, '$.action') = 'drop')
	  AND NOT EXISTS (
	    SELECT 1 FROM questions later
	    WHERE later.user_id = joined.user_id AND later.subject_ref = joined.subject_ref
	      AND later.kind IN ('recipe_joined', 'recipe_draft') AND later.id > joined.id
	  )
	LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectRestorableRecipeJoinedResult(res) : null;
}

function mapArrayToSelectRestorableRecipeJoinedResult(data: any) {
  const result: SelectRestorableRecipeJoinedResult = {
    id: data[0],
  };
  return result;
}
