import type { Database } from "better-sqlite3";

export type SelectLoggedSessionsParams = {
  user_id: number;
  day: string;
};

export type SelectLoggedSessionsResult = {
  day: string;
  session_key: string | null;
  rotation_entry: string | null;
  created_at: string;
};

export function selectLoggedSessions(
  db: Database,
  params: SelectLoggedSessionsParams,
): SelectLoggedSessionsResult[] {
  const sql = `
	-- Newest first, capped: a group not trained in 200 scheduled workouts starts over.
	SELECT day, session_key, rotation_entry, created_at FROM activity_sessions
	WHERE user_id = ? AND day <= ? AND session_key IS NOT NULL
	ORDER BY day DESC, id DESC LIMIT 200;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToSelectLoggedSessionsResult(data));
}

function mapArrayToSelectLoggedSessionsResult(data: any) {
  const result: SelectLoggedSessionsResult = {
    day: data[0],
    session_key: data[1],
    rotation_entry: data[2],
    created_at: data[3],
  };
  return result;
}
