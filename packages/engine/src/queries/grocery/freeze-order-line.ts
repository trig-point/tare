import type { Database } from "better-sqlite3";

export type FreezeOrderLineData = {
  now: string;
};

export type FreezeOrderLineParams = {
  id: number;
  revision: number;
};

export type FreezeOrderLineResult = {
  revision: number;
};

export function freezeOrderLine(
  db: Database,
  data: FreezeOrderLineData,
  params: FreezeOrderLineParams,
): FreezeOrderLineResult[] {
  const sql = `
	UPDATE grocery_order_lines
	SET state = 'frozen', revision = revision + 1, updated_at = ?
	WHERE id = ? AND state = 'open' AND revision = ? RETURNING revision;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.id, params.revision]);

  return rows.map((data) => mapArrayToFreezeOrderLineResult(data));
}

function mapArrayToFreezeOrderLineResult(data: any) {
  const result: FreezeOrderLineResult = {
    revision: data[0],
  };
  return result;
}
