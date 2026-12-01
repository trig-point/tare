SELECT id FROM grocery_line_attachments
WHERE line_id = :line_id AND line_revision_seen = :line_revision_seen
  AND generation = :generation AND restore_nonce = :restore_nonce LIMIT 1;
