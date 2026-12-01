UPDATE grocery_order_lines SET scanned_revision = CASE WHEN scanned_revision = revision THEN revision + 1 ELSE scanned_revision END, revision = revision + 1, updated_at = :now WHERE id = :id;
