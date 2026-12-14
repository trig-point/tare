import type { Database } from "better-sqlite3";

export type SelectContainerByItemParams = {
  user_id: number;
  planned_item_id: number;
};

export type SelectContainerByItemResult = {
  id: number;
  batch_id: number;
  number: number;
  state: string;
  revision: number;
  spoil_by: string | null;
  planned_item_id: number;
};

export function selectContainerByItem(
  db: Database,
  params: SelectContainerByItemParams,
): SelectContainerByItemResult | null {
  const sql = `
	SELECT id, batch_id, number, state, revision, spoil_by, planned_item_id
	FROM prep_containers
	WHERE user_id = ? AND planned_item_id = ?
	LIMIT 1
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.planned_item_id]);

  return res ? mapArrayToSelectContainerByItemResult(res) : null;
}

function mapArrayToSelectContainerByItemResult(data: any) {
  const result: SelectContainerByItemResult = {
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
