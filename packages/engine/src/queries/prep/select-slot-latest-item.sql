SELECT item.id, item.state, item.order_meal_id,
  EXISTS (
    SELECT 1 FROM meal_actions action
    WHERE action.user_id = item.user_id AND action.planned_item_id = item.id AND action.action = 'skip'
  ) AS person_skipped
FROM planned_items item
WHERE item.user_id = :user_id AND item.day = :day AND item.template_id = :template_id AND item.position = :position
ORDER BY item.id DESC LIMIT 1
