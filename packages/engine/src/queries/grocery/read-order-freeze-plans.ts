import type { Database } from "better-sqlite3";

export type ReadOrderFreezePlansParams = {
  freeze_ids: any;
};

export type ReadOrderFreezePlansResult = {
  freeze_id: number;
  number: number;
  runner_id: string;
  plan_hash: string;
};

export function readOrderFreezePlans(
  db: Database,
  params: ReadOrderFreezePlansParams,
): ReadOrderFreezePlansResult[] {
  const sql = `
	SELECT freeze_id, number, runner_id, plan_hash
	FROM grocery_freeze_plans
	WHERE freeze_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))
	ORDER BY freeze_id, number;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.freeze_ids]);

  return rows.map((data) => mapArrayToReadOrderFreezePlansResult(data));
}

function mapArrayToReadOrderFreezePlansResult(data: any) {
  const result: ReadOrderFreezePlansResult = {
    freeze_id: data[0],
    number: data[1],
    runner_id: data[2],
    plan_hash: data[3],
  };
  return result;
}
