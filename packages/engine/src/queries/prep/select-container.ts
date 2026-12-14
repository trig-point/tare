import type { Database } from "better-sqlite3";

export type SelectContainerParams = {
  user_id: number;
  id: number;
};

export type SelectContainerResult = {
  id: number;
  batch_id: number;
  number: number;
  state: string;
  revision: number;
  spoil_by: string | null;
  planned_item_id: number | null;
};

export function selectContainer(
  db: Database,
  params: SelectContainerParams,
): SelectContainerResult[] {
  const sql = `
	SELECT id, batch_id, number, state, revision, spoil_by, planned_item_id
	FROM prep_containers
	WHERE user_id = ? AND id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectContainerResult(data));
}

function mapArrayToSelectContainerResult(data: any) {
  const result: SelectContainerResult = {
    id: data[0],
    batch_id: data[1],
    number: data[2],
    state: data[3],
    revision: data[4],
    spoil_by: data[5],
    planned_item_id: data[6],
  };
  return result;
}
