SELECT payer_key, card_id, asked,
  EXISTS (
    SELECT 1 FROM plan_cards
    WHERE plan_cards.user_id = plan_payer_cards.user_id AND plan_cards.card_id = plan_payer_cards.card_id
  ) AS listed
FROM plan_payer_cards WHERE user_id = :user_id ORDER BY payer_key
