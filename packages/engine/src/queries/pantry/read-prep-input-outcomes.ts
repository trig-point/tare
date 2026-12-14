import type { Database } from "better-sqlite3";

export type ReadPrepInputOutcomesParams = {
  user_id: number;
  batch_id: number;
};

export type ReadPrepInputOutcomesResult = {
  position: number;
  generation: number | null;
  request_id: string | null;
  reason: string | null;
};

export function readPrepInputOutcomes(
  db: Database,
  params: ReadPrepInputOutcomesParams,
): ReadPrepInputOutcomesResult[] {
  const sql = `
	SELECT position, generation, request_id, reason FROM prep_input_outcomes
	WHERE user_id = ? AND batch_id = ? ORDER BY position;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToReadPrepInputOutcomesResult(data));
}

function mapArrayToReadPrepInputOutcomesResult(data: any) {
  const result: ReadPrepInputOutcomesResult = {
    position: data[0],
    generation: data[1],
    request_id: data[2],
    reason: data[3],
  };
  return result;
}
