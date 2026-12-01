import type { Database } from "better-sqlite3";

export type CloseReservedRequestData = {
  now: string;
};

export type CloseReservedRequestParams = {
  id: number;
  nonce: string;
};

export type CloseReservedRequestResult = {
  id: number;
};

export function closeReservedRequest(
  db: Database,
  data: CloseReservedRequestData,
  params: CloseReservedRequestParams,
): CloseReservedRequestResult[] {
  const sql = `
	UPDATE grocery_requests SET state = 'abandoned', updated_at = ?
	WHERE id = ? AND state = 'open' AND restore_nonce = ?
	AND NOT EXISTS (SELECT 1 FROM grocery_steps WHERE request_id = ? AND state IN ('sending', 'uncertain'))
	AND EXISTS (SELECT 1 FROM grocery_steps WHERE request_id = ? AND kind = 'stock_add' AND state = 'pending' AND stock_log_max IS NULL)
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.id, params.nonce, params.id, params.id]);

  return rows.map((data) => mapArrayToCloseReservedRequestResult(data));
}

function mapArrayToCloseReservedRequestResult(data: any) {
  const result: CloseReservedRequestResult = {
    id: data[0],
  };
  return result;
}
