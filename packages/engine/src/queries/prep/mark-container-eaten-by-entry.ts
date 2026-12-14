import type { Database } from "better-sqlite3";

export type MarkContainerEatenByEntryData = {
  client_id: string | null;
};

export type MarkContainerEatenByEntryParams = {
  user_id: number;
  id: number;
};

export type MarkContainerEatenByEntryResult = {
  id: number;
};

export function markContainerEatenByEntry(
  db: Database,
  data: MarkContainerEatenByEntryData,
  params: MarkContainerEatenByEntryParams,
): MarkContainerEatenByEntryResult[] {
  const sql = `
	UPDATE prep_containers SET state = 'eaten', revision = revision + 1, eaten_entry_client_id = ?
	WHERE user_id = ? AND id = ? AND state = 'fridge'
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.client_id, params.user_id, params.id]);

  return rows.map((data) => mapArrayToMarkContainerEatenByEntryResult(data));
}

function mapArrayToMarkContainerEatenByEntryResult(data: any) {
  const result: MarkContainerEatenByEntryResult = {
    id: data[0],
  };
  return result;
}
