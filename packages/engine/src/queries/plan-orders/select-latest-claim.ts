import type { Database } from "better-sqlite3";

export type SelectLatestClaimParams = {
  user_id: number;
  intent_id: number;
};

export type SelectLatestClaimResult = {
  id: number;
  intent_id: number;
  cart_id: number;
  mutation_id: string;
  payer_label: string;
  delivery_label: string;
  tip_percent: number;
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

export function selectLatestClaim(
  db: Database,
  params: SelectLatestClaimParams,
): SelectLatestClaimResult | null {
  const sql = `
	SELECT id, intent_id, cart_id, mutation_id, payer_label, delivery_label, tip_percent, window_end, claimed_at, result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, failure_reason, result_at, resolution, resolved_total_cents, resolved_at, resolve_mutation_id
	FROM plan_order_claims WHERE user_id = ? AND intent_id = ? ORDER BY id DESC LIMIT 1
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.intent_id]);

  return res ? mapArrayToSelectLatestClaimResult(res) : null;
}

function mapArrayToSelectLatestClaimResult(data: any) {
  const result: SelectLatestClaimResult = {
    id: data[0],
    intent_id: data[1],
    cart_id: data[2],
    mutation_id: data[3],
    payer_label: data[4],
    delivery_label: data[5],
    tip_percent: data[6],
    window_end: data[7],
    claimed_at: data[8],
    result_kind: data[9],
    result_total_cents: data[10],
    result_out_of_pocket_cents: data[11],
    overage_cents: data[12],
    external_order_id: data[13],
    failure_reason: data[14],
    result_at: data[15],
    resolution: data[16],
    resolved_total_cents: data[17],
    resolved_at: data[18],
    resolve_mutation_id: data[19],
  };
  return result;
}
