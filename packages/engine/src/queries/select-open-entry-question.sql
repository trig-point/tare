SELECT id, answer_schema FROM questions
WHERE user_id = :user_id AND kind = 'entry_nutrition'
  AND subject_ref = :subject_ref AND status = 'open'
LIMIT 1;
