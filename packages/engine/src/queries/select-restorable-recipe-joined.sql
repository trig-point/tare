SELECT joined.id
FROM questions joined
WHERE joined.user_id = :user_id AND joined.subject_ref = :subject_ref
  AND joined.kind = 'recipe_joined' AND joined.status = 'answered'
  AND (joined.answer IS NULL OR json_extract(joined.answer, '$.action') = 'drop')
  AND NOT EXISTS (
    SELECT 1 FROM questions later
    WHERE later.user_id = joined.user_id AND later.subject_ref = joined.subject_ref
      AND later.kind IN ('recipe_joined', 'recipe_draft') AND later.id > joined.id
  )
LIMIT 1;
