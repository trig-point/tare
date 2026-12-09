import type { Database } from "better-sqlite3";

export type UpdateActivityProposalData = {
  coach_proposal: string | null;
};

export type UpdateActivityProposalParams = {
  user_id: number;
  id: number;
};

export type UpdateActivityProposalResult = {
  changes: number;
};

export function updateActivityProposal(
  db: Database,
  data: UpdateActivityProposalData,
  params: UpdateActivityProposalParams,
): UpdateActivityProposalResult {
  const sql = `
	UPDATE activity_sessions SET coach_proposal = ? WHERE user_id = ? AND id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.coach_proposal,
      params.user_id,
      params.id,
    ]) as UpdateActivityProposalResult;
}
