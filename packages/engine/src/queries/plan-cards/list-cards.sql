SELECT card_id, brand, last_four FROM plan_cards
WHERE user_id = :user_id ORDER BY brand, last_four, card_id
