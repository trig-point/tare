UPDATE grocery_batch_lines
SET state = 'draft', revision = revision + 1, draft = :draft,
  provenance = :provenance,
  barcode_format = :barcode_format, plan = NULL, confirmed_plan = NULL,
  predecessors = '[]', substitutions = '[]'
WHERE batch_id = :batch_id AND number = :number AND state = 'executing' AND restore_hold = 0;
