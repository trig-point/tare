UPDATE grocery_batch_lines SET state = :state, revision = revision + 1
WHERE batch_id = :batch_id AND number = :number AND state != 'finished';
