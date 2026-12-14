import type { Database } from "better-sqlite3";

export type SelectLunchCreditIntentParams = {
  user_id: number;
  day: string;
};

export type SelectLunchCreditIntentResult = {
  id: number;
};

export function selectLunchCreditIntent(
  db: Database,
  params: SelectLunchCreditIntentParams,
): SelectLunchCreditIntentResult | null {
  const sql = `
	SELECT id FROM plan_order_intents
	WHERE user_id = ? AND day = ? AND purpose = 'lunch' AND state NOT IN ('failed', 'cancelled')
	ORDER BY state = 'placed', id DESC LIMIT 1
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.day]);

  return res ? mapArrayToSelectLunchCreditIntentResult(res) : null;
}

function mapArrayToSelectLunchCreditIntentResult(data: any) {
  const result: SelectLunchCreditIntentResult = {
    id: data[0],
  };
  return result;
}
