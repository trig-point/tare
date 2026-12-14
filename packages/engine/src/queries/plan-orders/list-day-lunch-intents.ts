import type { Database } from "better-sqlite3";

export type ListDayLunchIntentsParams = {
  user_id: number;
  day: string;
};

export type ListDayLunchIntentsResult = {
  id: number;
  user_id: number;
  state: string;
  changed_after_approval: number;
};

export function listDayLunchIntents(
  db: Database,
  params: ListDayLunchIntentsParams,
): ListDayLunchIntentsResult[] {
  const sql = `
	SELECT id, user_id, state, changed_after_approval FROM plan_order_intents
	WHERE user_id = ? AND day = ? AND purpose = 'lunch'
	ORDER BY id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToListDayLunchIntentsResult(data));
}

function mapArrayToListDayLunchIntentsResult(data: any) {
  const result: ListDayLunchIntentsResult = {
    id: data[0],
    user_id: data[1],
    state: data[2],
    changed_after_approval: data[3],
  };
  return result;
}
