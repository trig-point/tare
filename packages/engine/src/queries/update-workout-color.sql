UPDATE users SET workout_color = :workout_color WHERE id = :user_id
RETURNING workout_color;
