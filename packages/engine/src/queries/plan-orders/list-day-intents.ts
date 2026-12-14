import type { Database } from "better-sqlite3";

export type ListDayIntentsParams = {
  user_id: number;
  day: string;
};

export type ListDayIntentsResult = {
  id: number;
  week_id: number;
  day: string;
  purpose: string;
  payer_id: number;
  start_minute: number;
  end_minute: number;
  estimate_cents: number;
  state: string;
};

export function listDayIntents(
  db: Database,
  params: ListDayIntentsParams,
): ListDayIntentsResult[] {
  const sql = `
	SELECT id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state
	FROM plan_order_intents
	WHERE user_id = ? AND day = ? AND state IN ('approved', 'claimable')
	ORDER BY start_minute, id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToListDayIntentsResult(data));
}

function mapArrayToListDayIntentsResult(data: any) {
  const result: ListDayIntentsResult = {
    id: data[0],
    week_id: data[1],
    day: data[2],
    purpose: data[3],
    payer_id: data[4],
    start_minute: data[5],
    end_minute: data[6],
    estimate_cents: data[7],
    state: data[8],
  };
  return result;
}
