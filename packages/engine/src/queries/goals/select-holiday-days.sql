SELECT day FROM days
WHERE user_id = :user_id AND holiday_kcal IS NOT NULL AND day BETWEEN :from AND :to
ORDER BY day;
