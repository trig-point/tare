INSERT INTO grocery_order_lines
  (order_id, source_line_id, name, issuer_product_id, barcode, pack_text,
   delivered_micros, purchased_date, state, created_at, updated_at)
VALUES (:order_id, :source_line_id, :name, :issuer_product_id, :barcode, :pack_text,
        :delivered_micros, :purchased_date, :state, :now, :now);
