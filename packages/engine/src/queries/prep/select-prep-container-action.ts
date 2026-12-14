import type { Database } from "better-sqlite3";

export type SelectPrepContainerActionParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectPrepContainerActionResult = {
  action: string;
  container_id: number;
  request_hash: string;
  result: string;
};

export function selectPrepContainerAction(
  db: Database,
  params: SelectPrepContainerActionParams,
): SelectPrepContainerActionResult | null {
  const sql = `
	SELECT action, container_id, request_hash, result FROM prep_container_actions
	WHERE user_id = ? AND mutation_id = ?
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.mutation_id]);

  return res ? mapArrayToSelectPrepContainerActionResult(res) : null;
}

function mapArrayToSelectPrepContainerActionResult(data: any) {
  const result: SelectPrepContainerActionResult = {
    action: data[0],
    container_id: data[1],
    request_hash: data[2],
    result: data[3],
  };
  return result;
}
