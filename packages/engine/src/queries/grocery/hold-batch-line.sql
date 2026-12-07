UPDATE grocery_batch_lines SET restore_hold = 1, revision = revision + 1
WHERE batch_id = :batch_id AND number = :number AND state = 'executing' AND restore_hold = 0;
