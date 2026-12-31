import type { Database } from "better-sqlite3";

export type ReadHarborwallUserParams = {
  user_id: number;
};

export type ReadHarborwallUserResult = {
  app_user_id: string;
};

export function readHarborwallUser(
  db: Database,
  params: ReadHarborwallUserParams,
): ReadHarborwallUserResult | null {
  const sql = `
	SELECT app_user_id FROM agent_harborwall_users WHERE user_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id]);

  return res ? mapArrayToReadHarborwallUserResult(res) : null;
}

function mapArrayToReadHarborwallUserResult(data: any) {
  const result: ReadHarborwallUserResult = {
    app_user_id: data[0],
  };
  return result;
}
