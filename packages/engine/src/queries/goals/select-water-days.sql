SELECT day FROM daily_signals
WHERE user_id = :user_id AND metric = 'water' AND day BETWEEN :from AND :to
GROUP BY day HAVING sum(value) > 0
ORDER BY day;
