import type { Database } from "better-sqlite3";

export type CountFrozenUnrequestedResult = {
  open: number;
};

export function countFrozenUnrequested(
  db: Database,
): CountFrozenUnrequestedResult | null {
  const sql = `
	SELECT count(*) AS open FROM grocery_freeze_plans AS plan
	JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	WHERE freeze.state = 'frozen'
	AND NOT EXISTS (SELECT 1 FROM grocery_requests WHERE mutation_id = plan.runner_id)
	AND EXISTS (
	  SELECT 1 FROM grocery_freeze_lines AS frozen JOIN grocery_order_lines AS line ON line.id = frozen.line_id
	  WHERE frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	    AND line.state IN ('frozen', 'needs_attention', 'binding_pending') AND line.revision = frozen.line_revision
	);
	
	`;
  const res = db.prepare(sql).raw(true).get();

  return res ? mapArrayToCountFrozenUnrequestedResult(res) : null;
}

function mapArrayToCountFrozenUnrequestedResult(data: any) {
  const result: CountFrozenUnrequestedResult = {
    open: data[0],
  };
  return result;
}
