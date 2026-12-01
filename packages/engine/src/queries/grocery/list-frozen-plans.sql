SELECT plan.plan FROM grocery_freeze_plans AS plan
JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
WHERE freeze.state = 'frozen'
AND NOT EXISTS (SELECT 1 FROM grocery_requests WHERE mutation_id = plan.runner_id);
