import type { Database } from "better-sqlite3";

export type InsertFoodBarcodeParams = {
  user_id: number | null;
  food_id: number;
  barcode: string;
  created_at: string;
};

export type InsertFoodBarcodeResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertFoodBarcode(
  db: Database,
  params: InsertFoodBarcodeParams,
): InsertFoodBarcodeResult {
  const sql = `
	INSERT INTO food_barcodes (user_id, food_id, barcode, created_at)
	VALUES (?, ?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.food_id,
      params.barcode,
      params.created_at,
    ]) as InsertFoodBarcodeResult;
}
