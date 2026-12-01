UPDATE grocery_batch_lines
SET state = 'executing', plan = :plan, substitutions = :substitutions,
    revision = revision + 1
WHERE batch_id = :batch_id AND number = :number;
