import type { Database } from "better-sqlite3";

export type ListBatchReservationsParams = {
  user_id: number;
  batch_id: number;
};

export type ListBatchReservationsResult = {
  line_number: number;
  request_id: number | null;
  request_state: string | null;
  purchased: number;
};

export function listBatchReservations(
  db: Database,
  params: ListBatchReservationsParams,
): ListBatchReservationsResult[] {
  const sql = `
	SELECT reservation.line_number, request.id AS request_id, request.state AS request_state,
	       EXISTS (
	         SELECT 1 FROM grocery_steps AS step WHERE step.request_id = request.id
	         AND step.kind = 'stock_add' AND step.state IN ('confirmed', 'adopted')
	       ) AS purchased
	FROM grocery_batch_request_ids AS reservation
	LEFT JOIN grocery_requests AS request
	  ON request.user_id = reservation.user_id AND request.mutation_id = reservation.mutation_id
	WHERE reservation.user_id = ? AND reservation.batch_id = ?
	ORDER BY reservation.line_number, reservation.mutation_id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToListBatchReservationsResult(data));
}

function mapArrayToListBatchReservationsResult(data: any) {
  const result: ListBatchReservationsResult = {
    line_number: data[0],
    request_id: data[1],
    request_state: data[2],
    purchased: data[3],
  };
  return result;
}
