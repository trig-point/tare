import type { Database } from "better-sqlite3";

export type ListPayerNamesParams = {
  user_id: number;
};

export type ListPayerNamesResult = {
  id: number;
  name: string;
};

export function listPayerNames(
  db: Database,
  params: ListPayerNamesParams,
): ListPayerNamesResult[] {
  const sql = `
	SELECT id, name FROM plan_payers WHERE user_id = ?
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListPayerNamesResult(data));
}

function mapArrayToListPayerNamesResult(data: any) {
  const result: ListPayerNamesResult = {
    id: data[0],
    name: data[1],
  };
  return result;
}
