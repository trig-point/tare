SELECT question.answer
FROM questions question
WHERE question.user_id = :user_id AND question.kind = 'recipe_draft'
  AND question.status = 'answered' AND question.answer IS NOT NULL
  AND (
    json_extract(question.answer, '$.action') = 'change'
    OR NOT EXISTS (
      SELECT 1 FROM questions earlier
      WHERE earlier.user_id = question.user_id
        AND earlier.subject_ref = question.subject_ref
        AND earlier.id < question.id
        AND (
          (earlier.kind = 'recipe_draft' AND earlier.answer IS NOT NULL)
          OR earlier.kind = 'recipe_joined'
        )
    )
  )
ORDER BY question.answered_at DESC, question.id DESC
LIMIT :limit;
