SELECT reservation.batch_id, reservation.retired, batch.state AS batch_state,
       batch.generation, batch.restore_nonce, line.state AS line_state,
       line.restore_hold, line.plan
FROM grocery_batch_request_ids AS reservation
JOIN grocery_batches AS batch ON batch.id = reservation.batch_id
JOIN grocery_batch_lines AS line
  ON line.batch_id = reservation.batch_id AND line.number = reservation.line_number
WHERE reservation.user_id = :user_id AND reservation.mutation_id = :mutation_id;
