SELECT payer_id, start_minute, end_minute
FROM plan_payer_windows WHERE user_id = :user_id ORDER BY payer_id, start_minute
