import type { Database } from "better-sqlite3";

export type SetClaimResolutionData = {
  resolution: string | null;
  resolved_total_cents: number | null;
  resolved_at: string | null;
  resolve_mutation_id: string | null;
};

export type SetClaimResolutionParams = {
  user_id: number;
  id: number;
};

export type SetClaimResolutionResult = {
  changes: number;
};

export function setClaimResolution(
  db: Database,
  data: SetClaimResolutionData,
  params: SetClaimResolutionParams,
): SetClaimResolutionResult {
  const sql = `
	UPDATE plan_order_claims
	SET resolution = ?, resolved_total_cents = ?, resolved_at = ?,
	  resolve_mutation_id = ?
	WHERE user_id = ? AND id = ? AND resolution IS NULL
	
	`;
  return db
    .prepare(sql)
    .run([
      data.resolution,
      data.resolved_total_cents,
      data.resolved_at,
      data.resolve_mutation_id,
      params.user_id,
      params.id,
    ]) as SetClaimResolutionResult;
}
