import type { Database } from "better-sqlite3";

export type SetOrderIntentStateData = {
  state: string;
  changed_after_approval: number;
  cancelled_at: string | null;
};

export type SetOrderIntentStateParams = {
  user_id: number;
  id: number;
};

export type SetOrderIntentStateResult = {
  changes: number;
};

export function setOrderIntentState(
  db: Database,
  data: SetOrderIntentStateData,
  params: SetOrderIntentStateParams,
): SetOrderIntentStateResult {
  const sql = `
	UPDATE plan_order_intents
	SET state = ?, changed_after_approval = ?, cancelled_at = ?
	WHERE user_id = ? AND id = ?
	
	`;
  return db
    .prepare(sql)
    .run([
      data.state,
      data.changed_after_approval,
      data.cancelled_at,
      params.user_id,
      params.id,
    ]) as SetOrderIntentStateResult;
}
