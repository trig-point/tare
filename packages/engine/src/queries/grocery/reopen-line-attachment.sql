UPDATE grocery_line_attachments
SET line_revision_seen = :reopened_revision,
    unit_id = coalesce(:unit_id, unit_id),
    location_id = coalesce(:location_id, location_id),
    product_id = coalesce(:product_id, product_id),
    food_id = coalesce(:food_id, food_id)
WHERE line_id = :line_id AND line_revision_seen = :attached_revision
  AND generation = :generation AND restore_nonce = :restore_nonce;
