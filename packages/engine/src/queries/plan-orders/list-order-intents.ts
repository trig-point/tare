import type { Database } from "better-sqlite3";

export type ListOrderIntentsParams = {
  user_id: number;
  week_id: number;
};

export type ListOrderIntentsResult = {
  id: number;
  user_id: number;
  week_id: number;
  day: string;
  purpose: string;
  payer_id: number;
  start_minute: number;
  end_minute: number;
  estimate_cents: number;
  state: string;
  changed_after_approval: number;
  created_at: string;
  cancelled_at: string | null;
};

export function listOrderIntents(
  db: Database,
  params: ListOrderIntentsParams,
): ListOrderIntentsResult[] {
  const sql = `
	SELECT id, user_id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state, changed_after_approval, created_at, cancelled_at
	FROM plan_order_intents WHERE user_id = ? AND week_id = ? ORDER BY day, id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.week_id]);

  return rows.map((data) => mapArrayToListOrderIntentsResult(data));
}

function mapArrayToListOrderIntentsResult(data: any) {
  const result: ListOrderIntentsResult = {
    id: data[0],
    user_id: data[1],
    week_id: data[2],
    day: data[3],
    purpose: data[4],
    payer_id: data[5],
    start_minute: data[6],
    end_minute: data[7],
    estimate_cents: data[8],
    state: data[9],
    changed_after_approval: data[10],
    created_at: data[11],
    cancelled_at: data[12],
  };
  return result;
}
