SELECT container.id, container.state, container.number, container.spoil_by, container.planned_item_id,
  batch.recipe_name
FROM prep_containers container
JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
WHERE container.user_id = :user_id AND container.id = :id;
