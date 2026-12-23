import type { Database } from "better-sqlite3";

export type SelectCartRestaurantParams = {
  user_id: number;
  cart_id: number;
};

export type SelectCartRestaurantResult = {
  restaurant_name: string;
  item_name: string;
  kcal: number | null;
  kcal_low: number | null;
  kcal_high: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  provenance: string | null;
};

export function selectCartRestaurant(
  db: Database,
  params: SelectCartRestaurantParams,
): SelectCartRestaurantResult[] {
  const sql = `
	SELECT restaurant.name AS restaurant_name, item.name AS item_name,
	  variant.kcal, variant.kcal_low, variant.kcal_high,
	  variant.protein_g, variant.carbs_g, variant.fat_g, variant.provenance
	FROM plan_order_carts cart
	JOIN restaurant_items item ON item.user_id = cart.user_id AND item.id = cart.restaurant_item_id
	JOIN restaurants restaurant ON restaurant.user_id = item.user_id AND restaurant.id = item.restaurant_id
	JOIN restaurant_item_variants variant ON variant.user_id = cart.user_id
	  AND variant.item_id = cart.restaurant_item_id AND variant.variant = cart.restaurant_variant
	WHERE cart.user_id = ? AND cart.id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.cart_id]);

  return rows.map((data) => mapArrayToSelectCartRestaurantResult(data));
}

function mapArrayToSelectCartRestaurantResult(data: any) {
  const result: SelectCartRestaurantResult = {
    restaurant_name: data[0],
    item_name: data[1],
    kcal: data[2],
    kcal_low: data[3],
    kcal_high: data[4],
    protein_g: data[5],
    carbs_g: data[6],
    fat_g: data[7],
    provenance: data[8],
  };
  return result;
}
