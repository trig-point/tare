import type { Database } from "better-sqlite3";

export type SelectOpenDayRequestParams = {
  user_id: number;
  day: string;
};

export type SelectOpenDayRequestResult = {
  id: number;
  answer_schema: string;
};

export function selectOpenDayRequest(
  db: Database,
  params: SelectOpenDayRequestParams,
): SelectOpenDayRequestResult | null {
  const sql = `
	SELECT id, answer_schema FROM questions
	WHERE user_id = ? AND kind = 'sign_off_day'
	  AND subject_ref = ? AND status = 'open'
	LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.day]);

  return res ? mapArrayToSelectOpenDayRequestResult(res) : null;
}

function mapArrayToSelectOpenDayRequestResult(data: any) {
  const result: SelectOpenDayRequestResult = {
    id: data[0],
    answer_schema: data[1],
  };
  return result;
}
