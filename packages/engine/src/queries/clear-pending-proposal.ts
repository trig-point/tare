import type { Database } from "better-sqlite3";

export type ClearPendingProposalParams = {
  user_id: number;
  id: number;
};

export type ClearPendingProposalResult = {
  changes: number;
};

export function clearPendingProposal(
  db: Database,
  params: ClearPendingProposalParams,
): ClearPendingProposalResult {
  const sql = `
	UPDATE activity_sessions SET coach_proposal = NULL
	WHERE user_id = ? AND id = ? AND CAST(json_extract(coach_proposal, '$.status') AS TEXT) = 'pending';
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.id]) as ClearPendingProposalResult;
}
