-- The scheduled session a logged workout did (an alternate included) and the rotation entry it was done for.
ALTER TABLE activity_sessions ADD COLUMN session_key TEXT;
ALTER TABLE activity_sessions ADD COLUMN rotation_entry TEXT;

-- When the owner last changed next_session; it overrides logged history only after this.
ALTER TABLE workout_schedules ADD COLUMN next_session_at TEXT;

-- The guide named its session in client_id (guide:<day>:<session>) before these columns existed.
UPDATE activity_sessions SET session_key = substr(client_id, 18)
WHERE client_id GLOB 'guide:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]:?*'
  AND substr(client_id, 7, 10) = day
  AND EXISTS (
    SELECT 1 FROM workout_schedules AS schedule, json_each(schedule.document, '$.sessions') AS known
    WHERE schedule.user_id = activity_sessions.user_id
      AND known.key = substr(activity_sessions.client_id, 18)
  );

-- A rotation entry that is the session wins; an alternate listed by several entries has no one entry.
UPDATE activity_sessions SET rotation_entry = (
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM json_each(schedule.document, '$.rotation') AS entry
      WHERE entry.value = activity_sessions.session_key
    ) THEN activity_sessions.session_key
    ELSE (
      SELECT CASE WHEN count(DISTINCT entry.value) = 1 THEN min(entry.value) END
      FROM json_each(schedule.document, '$.rotation') AS entry,
        json_each(schedule.document, '$.sessions') AS owner,
        json_each(owner.value, '$.alternates') AS alternate
      WHERE owner.key = entry.value AND alternate.value = activity_sessions.session_key
    )
  END
  FROM workout_schedules AS schedule
  WHERE schedule.user_id = activity_sessions.user_id
)
WHERE session_key IS NOT NULL;
