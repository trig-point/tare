import type { Database } from "better-sqlite3";

export type ParkPlanLinesData = {
  now: string;
};

export type ParkPlanLinesParams = {
  runner_id: string;
};

export type ParkPlanLinesResult = {
  id: number;
};

export function parkPlanLines(
  db: Database,
  data: ParkPlanLinesData,
  params: ParkPlanLinesParams,
): ParkPlanLinesResult[] {
  const sql = `
	UPDATE grocery_order_lines SET state = 'needs_attention', updated_at = ?
	WHERE state IN ('frozen') AND EXISTS (
	  SELECT 1 FROM grocery_freeze_plans AS plan
	  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	  WHERE plan.runner_id = ? AND frozen.line_id = grocery_order_lines.id AND frozen.line_revision = grocery_order_lines.revision
	)
	RETURNING id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([data.now, params.runner_id]);

  return rows.map((data) => mapArrayToParkPlanLinesResult(data));
}

function mapArrayToParkPlanLinesResult(data: any) {
  const result: ParkPlanLinesResult = {
    id: data[0],
  };
  return result;
}
