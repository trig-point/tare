import type { Database } from "better-sqlite3";

export type ReadOrderFreezeLinesParams = {
  freeze_ids: any;
};

export type ReadOrderFreezeLinesResult = {
  freeze_id: number;
  plan_number: number;
  source_line_id: string;
};

export function readOrderFreezeLines(
  db: Database,
  params: ReadOrderFreezeLinesParams,
): ReadOrderFreezeLinesResult[] {
  const sql = `
	SELECT frozen.freeze_id, frozen.plan_number, line.source_line_id
	FROM grocery_freeze_lines AS frozen
	JOIN grocery_order_lines AS line ON line.id = frozen.line_id
	WHERE frozen.freeze_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))
	ORDER BY frozen.freeze_id, frozen.plan_number, line.source_line_id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.freeze_ids]);

  return rows.map((data) => mapArrayToReadOrderFreezeLinesResult(data));
}

function mapArrayToReadOrderFreezeLinesResult(data: any) {
  const result: ReadOrderFreezeLinesResult = {
    freeze_id: data[0],
    plan_number: data[1],
    source_line_id: data[2],
  };
  return result;
}
