UPDATE grocery_order_lines SET state = :next_state, updated_at = :now
WHERE state IN ('frozen', 'needs_attention') AND EXISTS (
  SELECT 1 FROM grocery_freeze_plans AS plan
  JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
  JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
  WHERE plan.runner_id = :runner_id AND freeze.state = 'frozen'
    AND freeze.restore_nonce = (SELECT nonce FROM grocery_restore_nonce)
    AND frozen.line_id = grocery_order_lines.id AND frozen.line_revision = grocery_order_lines.revision
)
RETURNING id;
