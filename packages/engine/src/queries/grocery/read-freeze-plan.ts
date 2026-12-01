import type { Database } from "better-sqlite3";

export type ReadFreezePlanParams = {
  runner_id: string;
};

export type ReadFreezePlanResult = {
  freeze_id: number;
  user_id: number;
  state: string;
  generation: number;
  restore_nonce: string;
  plan: string;
  plan_hash: string;
};

export function readFreezePlan(
  db: Database,
  params: ReadFreezePlanParams,
): ReadFreezePlanResult[] {
  const sql = `
	SELECT plan.freeze_id, freeze.user_id, freeze.state, freeze.generation, freeze.restore_nonce, plan.plan, plan.plan_hash
	FROM grocery_freeze_plans AS plan JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	WHERE plan.runner_id = ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.runner_id]);

  return rows.map((data) => mapArrayToReadFreezePlanResult(data));
}

function mapArrayToReadFreezePlanResult(data: any) {
  const result: ReadFreezePlanResult = {
    freeze_id: data[0],
    user_id: data[1],
    state: data[2],
    generation: data[3],
    restore_nonce: data[4],
    plan: data[5],
    plan_hash: data[6],
  };
  return result;
}
