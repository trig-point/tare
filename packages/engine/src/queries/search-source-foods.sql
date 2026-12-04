SELECT id, source, name, brand, serving_size, serving_unit FROM source_foods
WHERE NOT EXISTS (
  SELECT 1 FROM json_each(CAST(:words AS TEXT)) AS word
  WHERE source_foods.name NOT LIKE '%' || word.value || '%' ESCAPE '!'
)
ORDER BY name, id
LIMIT 20;
