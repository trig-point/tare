import type { Database } from "better-sqlite3";

export type FridgePlannedContainerData = {
  spoil_by: string | null;
  planned_item_id: number | null;
};

export type FridgePlannedContainerParams = {
  user_id: number;
  id: number;
};

export type FridgePlannedContainerResult = {
  id: number;
};

export function fridgePlannedContainer(
  db: Database,
  data: FridgePlannedContainerData,
  params: FridgePlannedContainerParams,
): FridgePlannedContainerResult[] {
  const sql = `
	UPDATE prep_containers SET state = 'fridge', spoil_by = ?, planned_item_id = ?, revision = revision + 1
	WHERE user_id = ? AND id = ? AND state = 'planned_prep'
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.spoil_by, data.planned_item_id, params.user_id, params.id]);

  return rows.map((data) => mapArrayToFridgePlannedContainerResult(data));
}

function mapArrayToFridgePlannedContainerResult(data: any) {
  const result: FridgePlannedContainerResult = {
    id: data[0],
  };
  return result;
}
