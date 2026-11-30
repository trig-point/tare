SELECT reservation.line_number, request.id AS request_id, request.state AS request_state,
       EXISTS (
         SELECT 1 FROM grocery_steps AS step WHERE step.request_id = request.id
         AND step.kind = 'stock_add' AND step.state IN ('confirmed', 'adopted')
       ) AS purchased
FROM grocery_batch_request_ids AS reservation
LEFT JOIN grocery_requests AS request
  ON request.user_id = reservation.user_id AND request.mutation_id = reservation.mutation_id
WHERE reservation.user_id = :user_id AND reservation.batch_id = :batch_id
ORDER BY reservation.line_number, reservation.mutation_id;
