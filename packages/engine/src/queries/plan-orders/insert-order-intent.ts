import type { Database } from "better-sqlite3";

export type InsertOrderIntentParams = {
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
};

export type InsertOrderIntentResult = {
  id: number;
};

export function insertOrderIntent(
  db: Database,
  params: InsertOrderIntentParams,
): InsertOrderIntentResult | null {
  const sql = `
	INSERT INTO plan_order_intents (user_id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state, changed_after_approval, created_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	RETURNING id
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.week_id,
      params.day,
      params.purpose,
      params.payer_id,
      params.start_minute,
      params.end_minute,
      params.estimate_cents,
      params.state,
      params.changed_after_approval,
      params.created_at,
    ]);

  return res ? mapArrayToInsertOrderIntentResult(res) : null;
}

function mapArrayToInsertOrderIntentResult(data: any) {
  const result: InsertOrderIntentResult = {
    id: data[0],
  };
  return result;
}
