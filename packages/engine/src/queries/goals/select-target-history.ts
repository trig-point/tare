import type { Database } from "better-sqlite3";

export type SelectTargetHistoryParams = {
  user_id: number;
  before: string;
};

export type SelectTargetHistoryResult = {
  computed_at: string;
  kcal: number;
  protein_g: number;
  protein_low_g: number | null;
};

export function selectTargetHistory(
  db: Database,
  params: SelectTargetHistoryParams,
): SelectTargetHistoryResult[] {
  const sql = `
	SELECT computed_at, kcal, protein_g, protein_low_g FROM target_results
	WHERE user_id = ? AND computed_at < ?
	ORDER BY computed_at, id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.before]);

  return rows.map((data) => mapArrayToSelectTargetHistoryResult(data));
}

function mapArrayToSelectTargetHistoryResult(data: any) {
  const result: SelectTargetHistoryResult = {
    computed_at: data[0],
    kcal: data[1],
    protein_g: data[2],
    protein_low_g: data[3],
  };
  return result;
}
