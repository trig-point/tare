UPDATE grocery_order_lines SET state = 'stocked', updated_at = :now
WHERE EXISTS (
  SELECT 1 FROM grocery_freeze_plans AS plan
  JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
  WHERE plan.runner_id = :runner_id AND frozen.line_id = grocery_order_lines.id
    AND frozen.line_revision = grocery_order_lines.revision
    AND ((grocery_order_lines.state = 'binding_pending' AND freeze.state = 'frozen')
      OR (:restored_purchase = 1 AND grocery_order_lines.state = 'needs_attention' AND freeze.state = 'released'))
)
RETURNING id;
