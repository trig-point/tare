UPDATE grocery_freezes SET state = 'released'
WHERE id = :id AND state = 'frozen' AND NOT EXISTS (
  SELECT 1 FROM grocery_freeze_lines AS frozen
  JOIN grocery_order_lines AS line ON line.id = frozen.line_id
  WHERE frozen.freeze_id = grocery_freezes.id AND line.revision = frozen.line_revision
    AND line.state IN ('frozen', 'needs_attention', 'binding_pending')
);
