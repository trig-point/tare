import type { Database } from "better-sqlite3";

export type HoldRestoredOrderLinesData = {
  now: string;
};

export type HoldRestoredOrderLinesResult = {
  changes: number;
};

export function holdRestoredOrderLines(
  db: Database,
  data: HoldRestoredOrderLinesData,
): HoldRestoredOrderLinesResult {
  const sql = `
	UPDATE grocery_order_lines SET
	  state = CASE WHEN state = 'binding_pending' THEN 'needs_attention' ELSE 'held' END,
	  revision = revision + CASE WHEN state = 'binding_pending' THEN 0 ELSE 1 END,
	  updated_at = ?
	WHERE state IN ('open', 'frozen', 'held', 'binding_pending')
	  OR (state = 'needs_attention' AND NOT EXISTS (
	    SELECT 1 FROM grocery_freeze_lines AS frozen
	    JOIN grocery_freeze_plans AS plan ON plan.freeze_id = frozen.freeze_id AND plan.number = frozen.plan_number
	    JOIN grocery_requests AS request ON request.mutation_id = plan.runner_id
	    WHERE frozen.line_id = grocery_order_lines.id AND frozen.line_revision = grocery_order_lines.revision
	      AND request.state = 'binding_pending'
	  ));
	
	`;
  return db.prepare(sql).run([data.now]) as HoldRestoredOrderLinesResult;
}
