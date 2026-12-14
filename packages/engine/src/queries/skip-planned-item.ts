import type { Database } from "better-sqlite3";

export type SkipPlannedItemData = {
  updated_at: string;
};

export type SkipPlannedItemParams = {
  user_id: number;
  id: number;
};

export type SkipPlannedItemResult = {
  id: number;
};

export function skipPlannedItem(
  db: Database,
  data: SkipPlannedItemData,
  params: SkipPlannedItemParams,
): SkipPlannedItemResult[] {
  const sql = `
	UPDATE planned_items SET state = 'skipped', revision = revision + 1, updated_at = ?
	WHERE user_id = ? AND id = ? AND state = 'planned'
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.updated_at, params.user_id, params.id]);

  return rows.map((data) => mapArrayToSkipPlannedItemResult(data));
}

function mapArrayToSkipPlannedItemResult(data: any) {
  const result: SkipPlannedItemResult = {
    id: data[0],
  };
  return result;
}
