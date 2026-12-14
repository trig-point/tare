import type { Database } from "better-sqlite3";

export type SelectLunchOrderNutritionParams = {
  user_id: number;
  intent_id: number;
};

export type SelectLunchOrderNutritionResult = {
  kcal: number | null;
  protein_g: number | null;
};

export function selectLunchOrderNutrition(
  db: Database,
  params: SelectLunchOrderNutritionParams,
): SelectLunchOrderNutritionResult[] {
  const sql = `
	SELECT variant.kcal, variant.protein_g
	FROM plan_order_carts cart
	JOIN restaurant_item_variants variant ON variant.user_id = cart.user_id
	  AND variant.item_id = cart.restaurant_item_id AND variant.variant = cart.restaurant_variant
	WHERE cart.user_id = ? AND cart.intent_id = ? AND cart.cleared_at IS NULL
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.intent_id]);

  return rows.map((data) => mapArrayToSelectLunchOrderNutritionResult(data));
}

function mapArrayToSelectLunchOrderNutritionResult(data: any) {
  const result: SelectLunchOrderNutritionResult = {
    kcal: data[0],
    protein_g: data[1],
  };
  return result;
}
