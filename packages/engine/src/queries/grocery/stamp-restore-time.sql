UPDATE grocery_restore_nonce SET restored_at = :now WHERE EXISTS (SELECT 1 FROM pantry_backup_marker);
