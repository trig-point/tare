SELECT answer FROM questions
WHERE user_id = :user_id AND kind = 'order_lunch_today' AND subject_ref = :subject_ref AND answer IS NOT NULL
ORDER BY id LIMIT 1
