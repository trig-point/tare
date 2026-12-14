import type { Database } from "better-sqlite3";

export type ListReservedEntriesParams = {
  user_id: number;
  day: string;
};

export type ListReservedEntriesResult = {
  client_id: string | null;
};

export function listReservedEntries(
  db: Database,
  params: ListReservedEntriesParams,
): ListReservedEntriesResult[] {
  const sql = `
	SELECT container.eaten_entry_client_id AS client_id
	FROM prep_containers container
	JOIN intake_entries entry ON entry.user_id = container.user_id AND entry.client_id = container.eaten_entry_client_id
	WHERE container.user_id = ? AND container.state = 'eaten' AND entry.day = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToListReservedEntriesResult(data));
}

function mapArrayToListReservedEntriesResult(data: any) {
  const result: ListReservedEntriesResult = {
    client_id: data[0],
  };
  return result;
}
