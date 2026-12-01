SELECT line.id, line.state, line.revision, frozen.line_revision
FROM grocery_freeze_plans AS plan
JOIN grocery_freeze_lines AS frozen ON frozen.freeze_id = plan.freeze_id AND frozen.plan_number = plan.number
JOIN grocery_order_lines AS line ON line.id = frozen.line_id
WHERE plan.runner_id = :runner_id;
