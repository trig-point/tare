import type { Database } from "better-sqlite3";

export type ListClosableIntentsParams = {
  user_id: number;
};

export type ListClosableIntentsResult = {
  id: number;
  day: string;
  start_minute: number;
  end_minute: number;
  state: string;
};

export function listClosableIntents(
  db: Database,
  params: ListClosableIntentsParams,
): ListClosableIntentsResult[] {
  const sql = `
	SELECT id, day, start_minute, end_minute, state
	FROM plan_order_intents
	WHERE user_id = ?
	  AND state IN ('unapproved', 'approved', 'awaiting_confirm', 'claimable', 'placing')
	ORDER BY id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListClosableIntentsResult(data));
}

function mapArrayToListClosableIntentsResult(data: any) {
  const result: ListClosableIntentsResult = {
    id: data[0],
    day: data[1],
    start_minute: data[2],
    end_minute: data[3],
    state: data[4],
  };
  return result;
}
