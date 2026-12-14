import type { Database } from "better-sqlite3";

export type DeleteMealActionParams = {
  user_id: number;
  mutation_id: string;
};

export type DeleteMealActionResult = {
  mutation_id: string;
};

export function deleteMealAction(
  db: Database,
  params: DeleteMealActionParams,
): DeleteMealActionResult | null {
  const sql = `
	DELETE FROM meal_actions WHERE user_id = ? AND mutation_id = ? RETURNING mutation_id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.mutation_id]);

  return res ? mapArrayToDeleteMealActionResult(res) : null;
}

function mapArrayToDeleteMealActionResult(data: any) {
  const result: DeleteMealActionResult = {
    mutation_id: data[0],
  };
  return result;
}
