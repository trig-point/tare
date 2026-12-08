import type { Database } from "better-sqlite3";

export type SelectLoggedSessionKeysParams = {
  user_id: number;
  day: string;
};

export type SelectLoggedSessionKeysResult = {
  session_key: string | null;
};

export function selectLoggedSessionKeys(
  db: Database,
  params: SelectLoggedSessionKeysParams,
): SelectLoggedSessionKeysResult[] {
  const sql = `
	SELECT session_key FROM activity_sessions WHERE user_id = ? AND day = ? AND session_key IS NOT NULL ORDER BY id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToSelectLoggedSessionKeysResult(data));
}

function mapArrayToSelectLoggedSessionKeysResult(data: any) {
  const result: SelectLoggedSessionKeysResult = {
    session_key: data[0],
  };
  return result;
}
