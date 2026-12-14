import type { Database } from "better-sqlite3";

export type SelectFreezeNoticeContainerParams = {
  user_id: number;
  id: number;
};

export type SelectFreezeNoticeContainerResult = {
  id: number;
  state: string;
  number: number;
  spoil_by: string | null;
  planned_item_id: number | null;
  recipe_name: string;
};

export function selectFreezeNoticeContainer(
  db: Database,
  params: SelectFreezeNoticeContainerParams,
): SelectFreezeNoticeContainerResult[] {
  const sql = `
	SELECT container.id, container.state, container.number, container.spoil_by, container.planned_item_id,
	  batch.recipe_name
	FROM prep_containers container
	JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
	WHERE container.user_id = ? AND container.id = ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToSelectFreezeNoticeContainerResult(data));
}

function mapArrayToSelectFreezeNoticeContainerResult(data: any) {
  const result: SelectFreezeNoticeContainerResult = {
    id: data[0],
    state: data[1],
    number: data[2],
    spoil_by: data[3],
    planned_item_id: data[4],
    recipe_name: data[5],
  };
  return result;
}
