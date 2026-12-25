INSERT INTO plan_payer_cards (user_id, payer_key, card_id)
VALUES (:user_id, :payer_key, :card_id)
ON CONFLICT (user_id, payer_key) DO UPDATE SET card_id = excluded.card_id, asked = 0
