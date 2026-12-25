SELECT day, value FROM daily_signals
WHERE user_id = :user_id AND metric = 'water' AND source = 'waterh'
  AND day BETWEEN :from AND :to;
