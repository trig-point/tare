UPDATE grocery_batch_request_ids SET retired = 1
WHERE batch_id = :batch_id AND line_number = :number AND retired = 0
  AND NOT EXISTS (
    SELECT 1 FROM grocery_requests AS request
    JOIN grocery_steps AS step ON step.request_id = request.id
    WHERE request.user_id = grocery_batch_request_ids.user_id
      AND request.mutation_id = grocery_batch_request_ids.mutation_id
      AND step.kind = 'stock_add' AND step.state IN ('confirmed', 'adopted')
  );
