import type { Database } from "better-sqlite3";

export type ListNextDayFoodsParams = {
  user_id: number;
};

export type ListNextDayFoodsResult = {
  medication_id: number;
  food_id: number;
  source_food_id: number | null;
  name: string;
  kcal: number | null;
  protein_g: number | null;
};

export function listNextDayFoods(
  db: Database,
  params: ListNextDayFoodsParams,
): ListNextDayFoodsResult[] {
  const sql = `
	SELECT medications.id AS medication_id, foods.id AS food_id, foods.source_food_id, foods.name, foods.kcal, foods.protein_g
	FROM medications
	JOIN foods ON foods.id = medications.next_day_food_id AND foods.user_id = ?
	WHERE NOT EXISTS (
	  SELECT 1 FROM regular_meals
	  WHERE regular_meals.user_id = ? AND regular_meals.food_id = foods.id
	    AND regular_meals.archived_at IS NOT NULL
	)
	ORDER BY medications.id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.user_id]);

  return rows.map((data) => mapArrayToListNextDayFoodsResult(data));
}

function mapArrayToListNextDayFoodsResult(data: any) {
  const result: ListNextDayFoodsResult = {
    medication_id: data[0],
    food_id: data[1],
    source_food_id: data[2],
    name: data[3],
    kcal: data[4],
    protein_g: data[5],
  };
  return result;
}
