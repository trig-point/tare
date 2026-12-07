import type { Database } from "better-sqlite3";

export type CloseRestoredOrderRequestsData = {
  now: string;
};

export type CloseRestoredOrderRequestsResult = {
  changes: number;
};

export function closeRestoredOrderRequests(
  db: Database,
  data: CloseRestoredOrderRequestsData,
): CloseRestoredOrderRequestsResult {
  const sql = `
	UPDATE grocery_requests SET state = 'abandoned', updated_at = ?
	WHERE state = 'open' AND EXISTS (
	  SELECT 1 FROM grocery_freeze_plans AS plan
	  JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
	  WHERE plan.runner_id = grocery_requests.mutation_id AND freeze.user_id = grocery_requests.user_id
	);
	
	`;
  return db.prepare(sql).run([data.now]) as CloseRestoredOrderRequestsResult;
}
