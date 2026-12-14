SELECT container.id, container.state, batch.food_id AS batch_food_id,
  item.id AS item_id, item.template_id, item.position, item.revision AS item_revision
FROM prep_containers container
JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
JOIN planned_items item ON item.user_id = container.user_id AND item.id = container.planned_item_id
WHERE container.user_id = :user_id AND container.state IN ('planned_prep', 'fridge')
  AND item.day = :day AND item.state = 'planned'
  AND item.template_id IS NOT NULL AND item.position IS NOT NULL
ORDER BY container.id
