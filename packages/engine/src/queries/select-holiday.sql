SELECT holiday_kcal, holiday_client_id, holiday_added_kcal FROM days WHERE user_id = :user_id AND day = :day LIMIT 1;
