import type { Database } from "better-sqlite3";

export type ReadFreezePlanLinesParams = {
  runner_id: string;
};

export type ReadFreezePlanLinesResult = {
  id: number;
  state: string;
  revision: number;
  line_revision: number;
};

export function readFreezePlanLines(
  db: Database,
  params: ReadFreezePlanLinesParams,
): ReadFreezePlanLinesResult[] {
  const sql = `
	SELECT line.id, line.state, line.revision, frozen.line_revision
	FROM grocery_freeze_plans AS plan
	JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	JOIN grocery_order_lines AS line ON line.id = frozen.line_id
	WHERE plan.runner_id = ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.runner_id]);

  return rows.map((data) => mapArrayToReadFreezePlanLinesResult(data));
}

function mapArrayToReadFreezePlanLinesResult(data: any) {
  const result: ReadFreezePlanLinesResult = {
    id: data[0],
    state: data[1],
    revision: data[2],
    line_revision: data[3],
  };
  return result;
}
