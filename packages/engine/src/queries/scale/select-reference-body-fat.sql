SELECT body_fat_pct FROM (
  SELECT day, measured_at AS taken_at, body_fat_pct
  FROM weights
  WHERE user_id = :user_id AND body_fat_pct IS NOT NULL AND source IS NOT 'scale'
  UNION ALL
  SELECT day, created_at AS taken_at, body_fat_pct
  FROM body_scans
  WHERE user_id = :user_id
)
ORDER BY day DESC, taken_at DESC
LIMIT 1;
