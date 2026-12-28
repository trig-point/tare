SELECT id, answer_schema FROM questions
WHERE user_id = :user_id AND subject_ref = :subject_ref AND status = 'open'
  AND kind IN ('recipe_draft', 'recipe_joined')
LIMIT 1;
