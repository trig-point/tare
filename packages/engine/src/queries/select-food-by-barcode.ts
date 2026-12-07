import type { Database } from "better-sqlite3";

export type SelectFoodByBarcodeParams = {
  user_id: number;
  barcode: string;
};

export type SelectFoodByBarcodeResult = {
  id: number;
  name: string;
  serving_size: number | null;
  serving_unit: string | null;
  kcal: number | null;
  protein_g: number | null;
};

export function selectFoodByBarcode(
  db: Database,
  params: SelectFoodByBarcodeParams,
): SelectFoodByBarcodeResult | null {
  const sql = `
	SELECT foods.id, foods.name, foods.serving_size, foods.serving_unit,
	       foods.kcal, foods.protein_g
	FROM food_barcodes
	JOIN foods ON foods.user_id = food_barcodes.user_id AND foods.id = food_barcodes.food_id
	WHERE food_barcodes.user_id = ? AND food_barcodes.barcode = ?
	LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.barcode]);

  return res ? mapArrayToSelectFoodByBarcodeResult(res) : null;
}

function mapArrayToSelectFoodByBarcodeResult(data: any) {
  const result: SelectFoodByBarcodeResult = {
    id: data[0],
    name: data[1],
    serving_size: data[2],
    serving_unit: data[3],
    kcal: data[4],
    protein_g: data[5],
  };
  return result;
}
