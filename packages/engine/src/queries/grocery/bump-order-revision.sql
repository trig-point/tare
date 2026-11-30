UPDATE grocery_orders SET revision = revision + 1, updated_at = :now WHERE id = :id;
