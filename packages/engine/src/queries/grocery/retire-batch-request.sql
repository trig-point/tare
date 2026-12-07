UPDATE grocery_batch_request_ids SET retired = 1
WHERE batch_id = :batch_id AND line_number = :number AND retired = 0;
