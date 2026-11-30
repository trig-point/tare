UPDATE grocery_order_lines
SET name = :name, issuer_product_id = :issuer_product_id, barcode = :barcode,
    pack_text = :pack_text, delivered_micros = :delivered_micros,
    purchased_date = :purchased_date, state = :state, revision = revision + 1, updated_at = :now
WHERE id = :id;
