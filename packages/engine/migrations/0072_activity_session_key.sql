-- The scheduled session a logged workout did (an alternate included) and the rotation entry it was done for.
ALTER TABLE activity_sessions ADD COLUMN session_key TEXT;
ALTER TABLE activity_sessions ADD COLUMN rotation_entry TEXT;

-- The guide named its session in client_id (guide:<day>:<session>) before these columns existed.
UPDATE activity_sessions SET session_key = substr(client_id, 18)
WHERE client_id GLOB 'guide:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]:?*'
  AND substr(client_id, 7, 10) = day
  AND EXISTS (
    SELECT 1 FROM workout_schedules
    WHERE workout_schedules.user_id = activity_sessions.user_id
      AND json_type(document, '$.sessions."' || substr(activity_sessions.client_id, 18) || '"') IS NOT NULL
  );

UPDATE activity_sessions SET rotation_entry = (
  SELECT entry.value
  FROM workout_schedules AS schedule, json_each(schedule.document, '$.rotation') AS entry
  WHERE schedule.user_id = activity_sessions.user_id
    AND (
      entry.value = activity_sessions.session_key
      OR EXISTS (
        SELECT 1 FROM json_each(schedule.document, '$.sessions."' || entry.value || '".alternates') AS alternate
        WHERE alternate.value = activity_sessions.session_key
      )
    )
  ORDER BY entry.key
  LIMIT 1
)
WHERE session_key IS NOT NULL;
