SELECT freeze_id, number, runner_id, plan_hash
FROM grocery_freeze_plans
WHERE freeze_id IN (SELECT value FROM json_each(CAST(:freeze_ids AS TEXT)))
ORDER BY freeze_id, number;
