DELETE FROM grocery_batch_lines
WHERE batch_id = :batch_id AND number = :number AND state = 'draft' AND restore_hold = 0
  AND NOT EXISTS (
    SELECT 1 FROM grocery_batch_request_ids
    WHERE batch_id = :batch_id AND line_number = :number
  )
RETURNING number;
