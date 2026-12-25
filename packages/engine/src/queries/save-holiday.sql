INSERT INTO days (user_id, day, holiday_kcal, holiday_client_id, holiday_added_kcal)
VALUES (:user_id, :day, :holiday_kcal, :holiday_client_id, :holiday_added_kcal)
ON CONFLICT (user_id, day) DO UPDATE SET
    holiday_kcal = :holiday_kcal,
    holiday_client_id = :holiday_client_id,
    holiday_added_kcal = :holiday_added_kcal;
