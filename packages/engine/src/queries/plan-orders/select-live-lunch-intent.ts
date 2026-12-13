import type { Database } from "better-sqlite3";

export type SelectLiveLunchIntentParams = {
  user_id: number;
  day: string;
};

export type SelectLiveLunchIntentResult = {
  id: number;
};

export function selectLiveLunchIntent(
  db: Database,
  params: SelectLiveLunchIntentParams,
): SelectLiveLunchIntentResult[] {
  const sql = `
	SELECT id FROM plan_order_intents
	WHERE user_id = ? AND day = ? AND purpose = 'lunch' AND state NOT IN ('placed', 'failed', 'cancelled')
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToSelectLiveLunchIntentResult(data));
}

function mapArrayToSelectLiveLunchIntentResult(data: any) {
  const result: SelectLiveLunchIntentResult = {
    id: data[0],
  };
  return result;
}
