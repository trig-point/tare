import type { Database } from "better-sqlite3";

export type SelectMealActionByEntryParams = {
  user_id: number;
  intake_entry_id: number;
  mutation_id: string;
};

export type SelectMealActionByEntryResult = {
  mutation_id: string;
  order_meal_id: number | null;
};

export function selectMealActionByEntry(
  db: Database,
  params: SelectMealActionByEntryParams,
): SelectMealActionByEntryResult | null {
  const sql = `
	SELECT mutation_id, order_meal_id FROM meal_actions
	WHERE user_id = ? AND intake_entry_id = ?
	  AND mutation_id = ? AND order_meal_id IS NOT NULL LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.intake_entry_id, params.mutation_id]);

  return res ? mapArrayToSelectMealActionByEntryResult(res) : null;
}

function mapArrayToSelectMealActionByEntryResult(data: any) {
  const result: SelectMealActionByEntryResult = {
    mutation_id: data[0],
    order_meal_id: data[1],
  };
  return result;
}
