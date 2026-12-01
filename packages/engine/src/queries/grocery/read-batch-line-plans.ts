import type { Database } from "better-sqlite3";

export type ReadBatchLinePlansParams = {
  batch_id: number;
};

export type ReadBatchLinePlansResult = {
  number: number;
  state: string;
  plan: string | null;
  confirmed_plan: string | null;
  predecessors: string;
  mutation_id: string | null;
};

export function readBatchLinePlans(
  db: Database,
  params: ReadBatchLinePlansParams,
): ReadBatchLinePlansResult[] {
  const sql = `
	SELECT line.number, line.state, line.plan, line.confirmed_plan, line.predecessors,
	       reservation.mutation_id
	FROM grocery_batch_lines AS line
	LEFT JOIN grocery_batch_request_ids AS reservation
	  ON reservation.batch_id = line.batch_id AND reservation.line_number = line.number
	  AND reservation.retired = 0
	WHERE line.batch_id = ?
	ORDER BY line.number;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.batch_id]);

  return rows.map((data) => mapArrayToReadBatchLinePlansResult(data));
}

function mapArrayToReadBatchLinePlansResult(data: any) {
  const result: ReadBatchLinePlansResult = {
    number: data[0],
    state: data[1],
    plan: data[2],
    confirmed_plan: data[3],
    predecessors: data[4],
    mutation_id: data[5],
  };
  return result;
}
