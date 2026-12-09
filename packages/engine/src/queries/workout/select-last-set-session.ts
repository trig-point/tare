import type { Database } from "better-sqlite3";

export type SelectLastSetSessionParams = {
  user_id: number;
  before_day: string;
  exercise: string;
};

export type SelectLastSetSessionResult = {
  id: number;
  day: string;
};

export function selectLastSetSession(
  db: Database,
  params: SelectLastSetSessionParams,
): SelectLastSetSessionResult | null {
  const sql = `
	SELECT activity_sessions.id, activity_sessions.day
	FROM activity_sessions JOIN activity_sets
	  ON activity_sets.user_id = activity_sessions.user_id AND activity_sets.session_id = activity_sessions.id
	WHERE activity_sessions.user_id = ? AND activity_sessions.day < ?
	  AND lower(activity_sets.exercise) = lower(?) AND activity_sets.set_type != 'warmup'
	ORDER BY activity_sessions.day DESC, activity_sessions.started_at DESC, activity_sessions.id DESC LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.before_day, params.exercise]);

  return res ? mapArrayToSelectLastSetSessionResult(res) : null;
}

function mapArrayToSelectLastSetSessionResult(data: any) {
  const result: SelectLastSetSessionResult = {
    id: data[0],
    day: data[1],
  };
  return result;
}
