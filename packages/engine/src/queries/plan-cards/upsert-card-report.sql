INSERT INTO plan_card_reports (user_id, reported_at)
VALUES (:user_id, :reported_at)
ON CONFLICT (user_id) DO UPDATE SET reported_at = excluded.reported_at
