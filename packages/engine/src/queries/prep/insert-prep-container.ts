import type { Database } from "better-sqlite3";

export type InsertPrepContainerParams = {
  user_id: number;
  batch_id: number;
  number: number;
};

export type InsertPrepContainerResult = {
  id: number;
};

export function insertPrepContainer(
  db: Database,
  params: InsertPrepContainerParams,
): InsertPrepContainerResult | null {
  const sql = `
	INSERT INTO prep_containers (user_id, batch_id, number) VALUES (?, ?, ?)
	RETURNING id
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.batch_id, params.number]);

  return res ? mapArrayToInsertPrepContainerResult(res) : null;
}

function mapArrayToInsertPrepContainerResult(data: any) {
  const result: InsertPrepContainerResult = {
    id: data[0],
  };
  return result;
}
