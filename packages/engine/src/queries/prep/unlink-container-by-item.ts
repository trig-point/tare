import type { Database } from "better-sqlite3";

export type UnlinkContainerByItemParams = {
  user_id: number;
  planned_item_id: number;
};

export type UnlinkContainerByItemResult = {
  id: number;
};

export function unlinkContainerByItem(
  db: Database,
  params: UnlinkContainerByItemParams,
): UnlinkContainerByItemResult[] {
  const sql = `
	UPDATE prep_containers SET planned_item_id = NULL, revision = revision + 1
	WHERE user_id = ? AND planned_item_id = ? AND state IN ('planned_prep', 'fridge')
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.planned_item_id]);

  return rows.map((data) => mapArrayToUnlinkContainerByItemResult(data));
}

function mapArrayToUnlinkContainerByItemResult(data: any) {
  const result: UnlinkContainerByItemResult = {
    id: data[0],
  };
  return result;
}
