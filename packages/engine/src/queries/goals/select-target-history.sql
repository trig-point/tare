SELECT computed_at, kcal, protein_g, protein_low_g FROM target_results
WHERE user_id = :user_id AND computed_at < :before
ORDER BY computed_at, id;
