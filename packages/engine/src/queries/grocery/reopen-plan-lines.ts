import type { Database } from "better-sqlite3";

export type ReopenPlanLinesData = {
  now: string;
};

export type ReopenPlanLinesParams = {
  runner_id: string;
};

export type ReopenPlanLinesResult = {
  id: number;
};

export function reopenPlanLines(
  db: Database,
  data: ReopenPlanLinesData,
  params: ReopenPlanLinesParams,
): ReopenPlanLinesResult[] {
  const sql = `
	UPDATE grocery_order_lines SET state = 'open', revision = revision + 1, updated_at = ?
	WHERE state IN ('frozen', 'needs_attention') AND EXISTS (
	  SELECT 1 FROM grocery_freeze_plans AS plan
	  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	  WHERE plan.runner_id = ? AND frozen.line_id = grocery_order_lines.id AND frozen.line_revision = grocery_order_lines.revision
	)
	RETURNING id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([data.now, params.runner_id]);

  return rows.map((data) => mapArrayToReopenPlanLinesResult(data));
}

function mapArrayToReopenPlanLinesResult(data: any) {
  const result: ReopenPlanLinesResult = {
    id: data[0],
  };
  return result;
}
