import type { Database } from "better-sqlite3";

export type SelectActivityProposalsParams = {
  user_id: number;
  from: string;
  to: string;
};

export type SelectActivityProposalsResult = {
  id: number;
  coach_proposal: string | null;
};

export function selectActivityProposals(
  db: Database,
  params: SelectActivityProposalsParams,
): SelectActivityProposalsResult[] {
  const sql = `
	SELECT id, coach_proposal FROM activity_sessions
	WHERE user_id = ? AND day BETWEEN ? AND ?;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.from, params.to]);

  return rows.map((data) => mapArrayToSelectActivityProposalsResult(data));
}

function mapArrayToSelectActivityProposalsResult(data: any) {
  const result: SelectActivityProposalsResult = {
    id: data[0],
    coach_proposal: data[1],
  };
  return result;
}
