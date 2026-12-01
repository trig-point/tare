SELECT plan.freeze_id, freeze.user_id, freeze.state, freeze.generation, freeze.restore_nonce, plan.plan, plan.plan_hash
FROM grocery_freeze_plans AS plan JOIN grocery_freezes AS freeze ON freeze.id = plan.freeze_id
WHERE plan.runner_id = :runner_id;
