UPDATE grocery_batch_lines
SET draft = :draft, provenance = :provenance, barcode_format = :barcode_format, revision = revision + 1
WHERE batch_id = :batch_id AND number = :number;
