import type { Database } from "better-sqlite3";

export type ListUpcomingIntentsParams = {
  user_id: number;
  first_day: string;
};

export type ListUpcomingIntentsResult = {
  payer_id: number;
  day: string;
  purpose: string;
  start_minute: number;
  end_minute: number;
  estimate_cents: number;
  state: string;
};

export function listUpcomingIntents(
  db: Database,
  params: ListUpcomingIntentsParams,
): ListUpcomingIntentsResult[] {
  const sql = `
	SELECT payer_id, day, purpose, start_minute, end_minute, estimate_cents, state
	FROM plan_order_intents
	WHERE user_id = ? AND day >= ? AND state NOT IN ('cancelled', 'failed')
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.first_day]);

  return rows.map((data) => mapArrayToListUpcomingIntentsResult(data));
}

function mapArrayToListUpcomingIntentsResult(data: any) {
  const result: ListUpcomingIntentsResult = {
    payer_id: data[0],
    day: data[1],
    purpose: data[2],
    start_minute: data[3],
    end_minute: data[4],
    estimate_cents: data[5],
    state: data[6],
  };
  return result;
}
