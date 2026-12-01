import type { Database } from "better-sqlite3";

export type ListFrozenPlansResult = {
  plan: string;
};

export function listFrozenPlans(db: Database): ListFrozenPlansResult[] {
  const sql = `
	SELECT plan.plan FROM grocery_freeze_plans AS plan
	JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	WHERE freeze.state = 'frozen'
	AND NOT EXISTS (SELECT 1 FROM grocery_requests WHERE mutation_id = plan.runner_id);
	
	`;
  const rows = db.prepare(sql).raw(true).all();

  return rows.map((data) => mapArrayToListFrozenPlansResult(data));
}

function mapArrayToListFrozenPlansResult(data: any) {
  const result: ListFrozenPlansResult = {
    plan: data[0],
  };
  return result;
}
