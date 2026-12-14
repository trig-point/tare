import type { Database } from "better-sqlite3";

export type ListUnapprovedWeekIntentsParams = {
  user_id: number;
  week_id: number;
};

export type ListUnapprovedWeekIntentsResult = {
  id: number;
  user_id: number;
  state: string;
  changed_after_approval: number;
};

export function listUnapprovedWeekIntents(
  db: Database,
  params: ListUnapprovedWeekIntentsParams,
): ListUnapprovedWeekIntentsResult[] {
  const sql = `
	SELECT id, user_id, state, changed_after_approval FROM plan_order_intents
	WHERE user_id = ? AND week_id = ? AND state = 'unapproved'
	ORDER BY id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.week_id]);

  return rows.map((data) => mapArrayToListUnapprovedWeekIntentsResult(data));
}

function mapArrayToListUnapprovedWeekIntentsResult(data: any) {
  const result: ListUnapprovedWeekIntentsResult = {
    id: data[0],
    user_id: data[1],
    state: data[2],
    changed_after_approval: data[3],
  };
  return result;
}
