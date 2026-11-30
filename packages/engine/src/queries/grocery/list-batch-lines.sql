SELECT number, state, revision, draft, provenance, barcode_format, restore_hold
FROM grocery_batch_lines WHERE batch_id = :batch_id ORDER BY number;
