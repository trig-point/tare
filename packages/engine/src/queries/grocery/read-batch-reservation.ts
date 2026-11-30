import type { Database } from "better-sqlite3";

export type ReadBatchReservationParams = {
  user_id: number;
  mutation_id: string;
};

export type ReadBatchReservationResult = {
  batch_id: number;
  retired: number;
  batch_state: string;
  generation: number;
  restore_nonce: string;
  line_state: string;
  restore_hold: number;
  plan: string | null;
};

export function readBatchReservation(
  db: Database,
  params: ReadBatchReservationParams,
): ReadBatchReservationResult[] {
  const sql = `
	SELECT reservation.batch_id, reservation.retired, batch.state AS batch_state,
	       batch.generation, batch.restore_nonce, line.state AS line_state,
	       line.restore_hold, line.plan
	FROM grocery_batch_request_ids AS reservation
	JOIN grocery_batches AS batch ON batch.id = reservation.batch_id
	JOIN grocery_batch_lines AS line
	  ON line.batch_id = reservation.batch_id AND line.number = reservation.line_number
	WHERE reservation.user_id = ? AND reservation.mutation_id = ?;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) => mapArrayToReadBatchReservationResult(data));
}

function mapArrayToReadBatchReservationResult(data: any) {
  const result: ReadBatchReservationResult = {
    batch_id: data[0],
    retired: data[1],
    batch_state: data[2],
    generation: data[3],
    restore_nonce: data[4],
    line_state: data[5],
    restore_hold: data[6],
    plan: data[7],
  };
  return result;
}
