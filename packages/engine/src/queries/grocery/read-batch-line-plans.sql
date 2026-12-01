SELECT line.number, line.state, line.plan, line.confirmed_plan, line.predecessors,
       reservation.mutation_id
FROM grocery_batch_lines AS line
LEFT JOIN grocery_batch_request_ids AS reservation
  ON reservation.batch_id = line.batch_id AND reservation.line_number = line.number
  AND reservation.retired = 0
WHERE line.batch_id = :batch_id
ORDER BY line.number;
