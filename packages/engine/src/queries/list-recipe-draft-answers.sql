SELECT question.answer,
  NOT EXISTS (
    SELECT 1 FROM questions earlier
    WHERE earlier.user_id = question.user_id AND earlier.kind = 'recipe_draft'
      AND earlier.subject_ref = question.subject_ref
      AND earlier.answer IS NOT NULL AND earlier.id < question.id
  ) AS first_answered
FROM questions question
WHERE question.user_id = :user_id AND question.kind = 'recipe_draft'
  AND question.status = 'answered' AND question.answer IS NOT NULL
ORDER BY question.answered_at DESC, question.id DESC
LIMIT :limit;
