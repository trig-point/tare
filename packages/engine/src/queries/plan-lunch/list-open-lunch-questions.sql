SELECT id, subject_ref FROM questions
WHERE user_id = :user_id AND kind = 'order_lunch_today' AND status = 'open'
ORDER BY id;
