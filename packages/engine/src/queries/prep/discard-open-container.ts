import type { Database } from "better-sqlite3";

export type DiscardOpenContainerParams = {
  user_id: number;
  id: number;
};

export type DiscardOpenContainerResult = {
  id: number;
};

export function discardOpenContainer(
  db: Database,
  params: DiscardOpenContainerParams,
): DiscardOpenContainerResult[] {
  const sql = `
	UPDATE prep_containers SET state = 'discarded', planned_item_id = NULL, revision = revision + 1
	WHERE user_id = ? AND id = ? AND state IN ('planned_prep', 'fridge', 'frozen')
	RETURNING id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToDiscardOpenContainerResult(data));
}

function mapArrayToDiscardOpenContainerResult(data: any) {
  const result: DiscardOpenContainerResult = {
    id: data[0],
  };
  return result;
}
