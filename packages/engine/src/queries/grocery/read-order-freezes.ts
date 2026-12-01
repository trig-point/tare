import type { Database } from "better-sqlite3";

export type ReadOrderFreezesParams = {
  order_id: number;
  user_id: number;
};

export type ReadOrderFreezesResult = {
  freeze_id: number;
  order_revision: number;
  state: string;
  created_at: string;
};

export function readOrderFreezes(
  db: Database,
  params: ReadOrderFreezesParams,
): ReadOrderFreezesResult[] {
  const sql = `
	SELECT id AS freeze_id, order_revision, state, created_at
	FROM grocery_freezes
	WHERE order_id = ? AND user_id = ?
	ORDER BY created_at DESC, id DESC LIMIT 60;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.order_id, params.user_id]);

  return rows.map((data) => mapArrayToReadOrderFreezesResult(data));
}

function mapArrayToReadOrderFreezesResult(data: any) {
  const result: ReadOrderFreezesResult = {
    freeze_id: data[0],
    order_revision: data[1],
    state: data[2],
    created_at: data[3],
  };
  return result;
}
