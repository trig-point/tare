import type { Database } from "better-sqlite3";

export type ListOrderLinesParams = {
  user_id: number;
  week_id: number;
};

export type ListOrderLinesResult = {
  intent_id: number;
  position: number;
  name: string;
  quantity: string;
  estimate_cents: number;
  freshness: string;
  keep_days: number | null;
  freeze_on_arrival: number;
};

export function listOrderLines(
  db: Database,
  params: ListOrderLinesParams,
): ListOrderLinesResult[] {
  const sql = `
	SELECT line.intent_id, line.position, line.name, line.quantity, line.estimate_cents, line.freshness, line.keep_days, line.freeze_on_arrival
	FROM plan_order_lines line
	JOIN plan_order_intents intent ON intent.user_id = line.user_id AND intent.id = line.intent_id
	WHERE line.user_id = ? AND intent.week_id = ?
	ORDER BY line.intent_id, line.position
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.week_id]);

  return rows.map((data) => mapArrayToListOrderLinesResult(data));
}

function mapArrayToListOrderLinesResult(data: any) {
  const result: ListOrderLinesResult = {
    intent_id: data[0],
    position: data[1],
    name: data[2],
    quantity: data[3],
    estimate_cents: data[4],
    freshness: data[5],
    keep_days: data[6],
    freeze_on_arrival: data[7],
  };
  return result;
}
