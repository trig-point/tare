CREATE TABLE food_barcodes (
  user_id INTEGER NOT NULL,
  food_id INTEGER NOT NULL,
  barcode TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, barcode),
  FOREIGN KEY (user_id, food_id) REFERENCES foods(user_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX food_barcodes_food ON food_barcodes(user_id, food_id);
