import type { Database } from "better-sqlite3";

export type ListRecoverablePlansResult = {
  runner_id: string;
};

export function listRecoverablePlans(
  db: Database,
): ListRecoverablePlansResult[] {
  const sql = `
	SELECT plan.runner_id FROM grocery_freeze_plans AS plan
	JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	WHERE freeze.state = 'frozen' AND EXISTS (
	  SELECT 1 FROM grocery_freeze_lines AS frozen
	  JOIN grocery_order_lines AS line ON line.id = frozen.line_id
	  WHERE frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	    AND line.revision = frozen.line_revision AND line.state IN ('frozen', 'needs_attention', 'binding_pending')
	)
	ORDER BY plan.freeze_id, plan.number;
	
	`;
  const rows = db.prepare(sql).raw(true).all();

  return rows.map((data) => mapArrayToListRecoverablePlansResult(data));
}

function mapArrayToListRecoverablePlansResult(data: any) {
  const result: ListRecoverablePlansResult = {
    runner_id: data[0],
  };
  return result;
}
