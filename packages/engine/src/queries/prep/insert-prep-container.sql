INSERT INTO prep_containers (user_id, batch_id, number) VALUES (:user_id, :batch_id, :number)
RETURNING id
