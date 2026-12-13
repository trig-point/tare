import type { Database } from "better-sqlite3";

export type ListPrepContainerIdsParams = {
  user_id: number;
  batch_id: number;
};

export type ListPrepContainerIdsResult = {
  id: number;
};

export function listPrepContainerIds(
  db: Database,
  params: ListPrepContainerIdsParams,
): ListPrepContainerIdsResult[] {
  const sql = `
	SELECT id FROM prep_containers WHERE user_id = ? AND batch_id = ? ORDER BY number
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToListPrepContainerIdsResult(data));
}

function mapArrayToListPrepContainerIdsResult(data: any) {
  const result: ListPrepContainerIdsResult = {
    id: data[0],
  };
  return result;
}
