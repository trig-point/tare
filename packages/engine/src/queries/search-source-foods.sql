SELECT id, source, name, brand, serving_size, serving_unit, kcal, protein_g FROM source_foods
WHERE NOT EXISTS (
  SELECT 1 FROM json_each(CAST(:words AS TEXT)) AS word
  WHERE source_foods.name NOT LIKE '%' || word.value || '%' ESCAPE '!'
)
ORDER BY
  -- Exact and whole-phrase matches rank first, so the 20-row limit drops looser ones.
  CASE
    WHEN name LIKE :phrase ESCAPE '!' THEN 0
    WHEN name LIKE '%' || :phrase || '%' ESCAPE '!' THEN 1
    ELSE 2
  END,
  name, id
LIMIT 20;
