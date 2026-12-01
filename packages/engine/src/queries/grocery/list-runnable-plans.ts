import type { Database } from "better-sqlite3";

export type ListRunnablePlansParams = {
  user_id: number;
};

export type ListRunnablePlansResult = {
  runner_id: string;
  plan: string;
};

export function listRunnablePlans(
  db: Database,
  params: ListRunnablePlansParams,
): ListRunnablePlansResult[] {
  const sql = `
	SELECT plan.runner_id, plan.plan FROM grocery_freeze_plans AS plan
	JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	WHERE freeze.user_id = ? AND freeze.state = 'frozen'
	AND NOT EXISTS (SELECT 1 FROM grocery_requests AS request WHERE request.mutation_id = plan.runner_id AND request.state <> 'open')
	AND EXISTS (SELECT 1 FROM grocery_freeze_lines AS frozen WHERE frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number)
	AND NOT EXISTS (
	  SELECT 1 FROM grocery_freeze_lines AS frozen JOIN grocery_order_lines AS line ON line.id = frozen.line_id
	  WHERE frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	    AND (line.state <> 'frozen' OR line.revision <> frozen.line_revision)
	)
	ORDER BY plan.freeze_id, plan.number;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListRunnablePlansResult(data));
}

function mapArrayToListRunnablePlansResult(data: any) {
  const result: ListRunnablePlansResult = {
    runner_id: data[0],
    plan: data[1],
  };
  return result;
}
