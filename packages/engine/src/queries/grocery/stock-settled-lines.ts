import type { Database } from "better-sqlite3";

export type StockSettledLinesData = {
  now: string;
};

export type StockSettledLinesParams = {
  runner_id: string;
  restored_purchase: number;
};

export type StockSettledLinesResult = {
  id: number;
};

export function stockSettledLines(
  db: Database,
  data: StockSettledLinesData,
  params: StockSettledLinesParams,
): StockSettledLinesResult[] {
  const sql = `
	UPDATE grocery_order_lines SET state = 'stocked', updated_at = ?
	WHERE EXISTS (
	  SELECT 1 FROM grocery_freeze_plans AS plan
	  JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
	  WHERE plan.runner_id = ? AND frozen.line_id = grocery_order_lines.id
	    AND frozen.line_revision = grocery_order_lines.revision
	    AND ((grocery_order_lines.state = 'binding_pending' AND freeze.state = 'frozen')
	      OR (? = 1 AND grocery_order_lines.state = 'needs_attention' AND freeze.state = 'released'))
	)
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.runner_id, params.restored_purchase]);

  return rows.map((data) => mapArrayToStockSettledLinesResult(data));
}

function mapArrayToStockSettledLinesResult(data: any) {
  const result: StockSettledLinesResult = {
    id: data[0],
  };
  return result;
}
