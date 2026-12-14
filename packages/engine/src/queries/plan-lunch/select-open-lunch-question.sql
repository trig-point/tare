SELECT id, user_id, kind, subject_ref, prompt, answer_schema, status, answer, created_at, answered_at FROM questions
WHERE user_id = :user_id AND kind = 'order_lunch_today' AND subject_ref = :subject_ref AND status = 'open'
ORDER BY id LIMIT 1;
