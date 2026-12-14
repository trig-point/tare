import type { Database } from "better-sqlite3";

export type MarkContainerEatenParams = {
  user_id: number;
  id: number;
};

export type MarkContainerEatenResult = {
  id: number;
};

export function markContainerEaten(
  db: Database,
  params: MarkContainerEatenParams,
): MarkContainerEatenResult[] {
  const sql = `
	UPDATE prep_containers SET state = 'eaten', revision = revision + 1
	WHERE user_id = ? AND id = ? AND state = 'fridge'
	RETURNING id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.id]);

  return rows.map((data) => mapArrayToMarkContainerEatenResult(data));
}

function mapArrayToMarkContainerEatenResult(data: any) {
  const result: MarkContainerEatenResult = {
    id: data[0],
  };
  return result;
}
