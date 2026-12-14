import type { Database } from "better-sqlite3";

export type FreezeFridgeContainerParams = {
  user_id: number;
  id: number;
};

export type FreezeFridgeContainerResult = {
  id: number;
};

export function freezeFridgeContainer(
  db: Database,
  params: FreezeFridgeContainerParams,
): FreezeFridgeContainerResult[] {
  const sql = `
	UPDATE prep_containers SET state = 'frozen', planned_item_id = NULL, spoil_by = NULL, revision = revision + 1
	WHERE user_id = ? AND id = ? AND state = 'fridge'
	RETURNING id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToFreezeFridgeContainerResult(data));
}

function mapArrayToFreezeFridgeContainerResult(data: any) {
  const result: FreezeFridgeContainerResult = {
    id: data[0],
  };
  return result;
}
