import type { Database } from "better-sqlite3";

export type UpdateOrderIntentData = {
  payer_id: number;
  start_minute: number;
  end_minute: number;
  estimate_cents: number;
};

export type UpdateOrderIntentParams = {
  user_id: number;
  id: number;
};

export type UpdateOrderIntentResult = {
  changes: number;
};

export function updateOrderIntent(
  db: Database,
  data: UpdateOrderIntentData,
  params: UpdateOrderIntentParams,
): UpdateOrderIntentResult {
  const sql = `
	UPDATE plan_order_intents
	SET payer_id = ?, start_minute = ?, end_minute = ?, estimate_cents = ?
	WHERE user_id = ? AND id = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.payer_id,
      data.start_minute,
      data.end_minute,
      data.estimate_cents,
      params.user_id,
      params.id,
    ]) as UpdateOrderIntentResult;
}
