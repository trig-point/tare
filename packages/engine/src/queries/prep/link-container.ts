import type { Database } from "better-sqlite3";

export type LinkContainerData = {
  planned_item_id: number | null;
};

export type LinkContainerParams = {
  user_id: number;
  id: number;
};

export type LinkContainerResult = {
  id: number;
};

export function linkContainer(
  db: Database,
  data: LinkContainerData,
  params: LinkContainerParams,
): LinkContainerResult[] {
  const sql = `
	UPDATE prep_containers SET planned_item_id = ?, revision = revision + 1
	WHERE user_id = ? AND id = ? AND state IN ('planned_prep', 'fridge')
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.planned_item_id, params.user_id, params.id]);

  return rows.map((data) => mapArrayToLinkContainerResult(data));
}

function mapArrayToLinkContainerResult(data: any) {
  const result: LinkContainerResult = {
    id: data[0],
  };
  return result;
}
