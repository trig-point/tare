import type { Database } from "better-sqlite3";

export type SelectActivityByClientParams = {
  user_id: number;
  client_id: string;
};

export type SelectActivityByClientResult = {
  id: number;
  user_id: number;
  client_id: string;
  timing: string;
  started_at: string | null;
  day: string;
  duration_minutes: number | null;
  kind: string;
  calories: number | null;
  notes: string | null;
  source: string;
  source_record_id: string | null;
  session_key: string | null;
  rotation_entry: string | null;
  created_at: string;
};

export function selectActivityByClient(
  db: Database,
  params: SelectActivityByClientParams,
): SelectActivityByClientResult | null {
  const sql = `
	SELECT id, user_id, client_id, timing, started_at, day, duration_minutes, kind, calories, notes, source, source_record_id, session_key, rotation_entry, created_at
	FROM activity_sessions WHERE user_id = ? AND client_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.client_id]);

  return res ? mapArrayToSelectActivityByClientResult(res) : null;
}

function mapArrayToSelectActivityByClientResult(data: any) {
  const result: SelectActivityByClientResult = {
    id: data[0],
    user_id: data[1],
    client_id: data[2],
    timing: data[3],
    started_at: data[4],
    day: data[5],
    duration_minutes: data[6],
    kind: data[7],
    calories: data[8],
    notes: data[9],
    source: data[10],
    source_record_id: data[11],
    session_key: data[12],
    rotation_entry: data[13],
    created_at: data[14],
  };
  return result;
}
