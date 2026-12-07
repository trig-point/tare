import type { Database } from "better-sqlite3";

export type RetireBatchRequestParams = {
  batch_id: number;
  number: number;
};

export type RetireBatchRequestResult = {
  changes: number;
};

export function retireBatchRequest(
  db: Database,
  params: RetireBatchRequestParams,
): RetireBatchRequestResult {
  const sql = `
	UPDATE grocery_batch_request_ids SET retired = 1
	WHERE batch_id = ? AND line_number = ? AND retired = 0
	  AND NOT EXISTS (
	    SELECT 1 FROM grocery_requests AS request
	    JOIN grocery_steps AS step ON step.request_id = request.id
	    WHERE request.user_id = grocery_batch_request_ids.user_id
	      AND request.mutation_id = grocery_batch_request_ids.mutation_id
	      AND step.kind = 'stock_add' AND step.state IN ('confirmed', 'adopted')
	  );
	
	`;
  return db
    .prepare(sql)
    .run([params.batch_id, params.number]) as RetireBatchRequestResult;
}
