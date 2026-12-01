UPDATE grocery_order_lines SET scanned_barcode = :code, scanned_format = :format,
  scanned_revision = revision + 1, revision = revision + 1, updated_at = :now WHERE id = :id;
