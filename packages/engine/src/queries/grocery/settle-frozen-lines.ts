import type { Database } from "better-sqlite3";

export type SettleFrozenLinesData = {
  next_state: string;
  now: string;
};

export type SettleFrozenLinesParams = {
  runner_id: string;
};

export type SettleFrozenLinesResult = {
  id: number;
};

export function settleFrozenLines(
  db: Database,
  data: SettleFrozenLinesData,
  params: SettleFrozenLinesParams,
): SettleFrozenLinesResult[] {
  const sql = `
	UPDATE grocery_order_lines SET state = ?, updated_at = ?
	WHERE state IN ('frozen', 'needs_attention') AND EXISTS (
	  SELECT 1 FROM grocery_freeze_plans AS plan
	  JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	  WHERE plan.runner_id = ? AND freeze.state = 'frozen'
	    AND freeze.restore_nonce = (SELECT nonce FROM grocery_restore_nonce)
	    AND frozen.line_id = grocery_order_lines.id AND frozen.line_revision = grocery_order_lines.revision
	)
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.next_state, data.now, params.runner_id]);

  return rows.map((data) => mapArrayToSettleFrozenLinesResult(data));
}

function mapArrayToSettleFrozenLinesResult(data: any) {
  const result: SettleFrozenLinesResult = {
    id: data[0],
  };
  return result;
}
