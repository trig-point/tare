import type { Database } from "better-sqlite3";

export type ListBatchContainersParams = {
  user_id: number;
  batch_id: number;
};

export type ListBatchContainersResult = {
  id: number;
  number: number;
  state: string;
  revision: number;
  spoil_by: string | null;
  planned_item_id: number | null;
};

export function listBatchContainers(
  db: Database,
  params: ListBatchContainersParams,
): ListBatchContainersResult[] {
  const sql = `
	SELECT id, number, state, revision, spoil_by, planned_item_id
	FROM prep_containers
	WHERE user_id = ? AND batch_id = ?
	ORDER BY number
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToListBatchContainersResult(data));
}

function mapArrayToListBatchContainersResult(data: any) {
  const result: ListBatchContainersResult = {
    id: data[0],
    number: data[1],
    state: data[2],
    revision: data[3],
    spoil_by: data[4],
    planned_item_id: data[5],
  };
  return result;
}
