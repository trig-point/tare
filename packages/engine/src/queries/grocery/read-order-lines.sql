SELECT id, source_line_id, name, issuer_product_id, barcode, pack_text, delivered_micros,
       purchased_date, state, revision, scanned_barcode, scanned_format, scanned_revision
FROM grocery_order_lines WHERE order_id = :order_id ORDER BY id;
