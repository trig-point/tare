SELECT container.id, container.state, container.spoil_by, container.planned_item_id,
  batch.slot AS batch_slot, batch.food_id AS batch_food_id, batch.prep_day,
  item.day AS item_day, item.template_id AS item_template_id, item.position AS item_position,
  item.state AS item_state, item.revision AS item_revision
FROM prep_containers container
JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
LEFT JOIN planned_items item ON item.user_id = container.user_id AND item.id = container.planned_item_id
WHERE container.user_id = :user_id AND container.state IN ('planned_prep', 'fridge')
ORDER BY container.id
