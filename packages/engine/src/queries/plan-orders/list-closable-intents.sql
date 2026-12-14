SELECT id, day, start_minute, end_minute, state
FROM plan_order_intents
WHERE user_id = :user_id
  AND state IN ('unapproved', 'approved', 'awaiting_confirm', 'claimable', 'placing')
ORDER BY id
