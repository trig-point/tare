UPDATE grocery_order_lines SET state = 'held', revision = revision + 1, updated_at = :now
WHERE EXISTS (
  SELECT 1 FROM grocery_freeze_plans AS plan
  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
  WHERE plan.runner_id = :runner_id AND frozen.line_id = grocery_order_lines.id
    AND frozen.line_revision = grocery_order_lines.revision
    AND grocery_order_lines.state IN ('frozen', 'needs_attention', 'binding_pending')
);
