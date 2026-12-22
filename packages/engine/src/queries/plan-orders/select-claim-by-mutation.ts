import type { Database } from "better-sqlite3";

export type SelectClaimByMutationParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectClaimByMutationResult = {
  id: number;
  intent_id: number;
  cart_id: number;
  mutation_id: string;
  payer_label: string;
  delivery_label: string;
  window_end: string;
  claimed_at: string;
  result_kind: string | null;
  result_total_cents: number | null;
  result_out_of_pocket_cents: number | null;
  overage_cents: number | null;
  external_order_id: string | null;
  failure_reason: string | null;
  result_at: string | null;
  resolution: string | null;
  resolved_total_cents: number | null;
  resolved_at: string | null;
  resolve_mutation_id: string | null;
};

export function selectClaimByMutation(
  db: Database,
  params: SelectClaimByMutationParams,
): SelectClaimByMutationResult[] {
  const sql = `
	SELECT id, intent_id, cart_id, mutation_id, payer_label, delivery_label, window_end, claimed_at, result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, failure_reason, result_at, resolution, resolved_total_cents, resolved_at, resolve_mutation_id
	FROM plan_order_claims WHERE user_id = ? AND mutation_id = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) => mapArrayToSelectClaimByMutationResult(data));
}

function mapArrayToSelectClaimByMutationResult(data: any) {
  const result: SelectClaimByMutationResult = {
    id: data[0],
    intent_id: data[1],
    cart_id: data[2],
    mutation_id: data[3],
    payer_label: data[4],
    delivery_label: data[5],
    window_end: data[6],
    claimed_at: data[7],
    result_kind: data[8],
    result_total_cents: data[9],
    result_out_of_pocket_cents: data[10],
    overage_cents: data[11],
    external_order_id: data[12],
    failure_reason: data[13],
    result_at: data[14],
    resolution: data[15],
    resolved_total_cents: data[16],
    resolved_at: data[17],
    resolve_mutation_id: data[18],
  };
  return result;
}
