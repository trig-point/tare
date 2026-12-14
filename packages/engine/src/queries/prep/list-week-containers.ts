import type { Database } from "better-sqlite3";

export type ListWeekContainersParams = {
  user_id: number;
  week_start: string;
};

export type ListWeekContainersResult = {
  id: number;
  batch_id: number;
  number: number;
  state: string;
  revision: number;
};

export function listWeekContainers(
  db: Database,
  params: ListWeekContainersParams,
): ListWeekContainersResult[] {
  const sql = `
	SELECT container.id, container.batch_id, container.number, container.state, container.revision
	FROM prep_containers container
	JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
	JOIN plan_weeks week ON week.user_id = batch.user_id AND week.id = batch.week_id
	WHERE container.user_id = ? AND week.start_day = ?
	ORDER BY container.batch_id, container.number
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.week_start]);

  return rows.map((data) => mapArrayToListWeekContainersResult(data));
}

function mapArrayToListWeekContainersResult(data: any) {
  const result: ListWeekContainersResult = {
    id: data[0],
    batch_id: data[1],
    number: data[2],
    state: data[3],
    revision: data[4],
  };
  return result;
}
