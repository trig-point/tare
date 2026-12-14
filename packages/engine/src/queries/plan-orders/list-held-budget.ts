import type { Database } from "better-sqlite3";

export type ListHeldBudgetParams = {
  user_id: number;
  payer_id: number;
  day: string;
};

export type ListHeldBudgetResult = {
  intent_id: number;
  state: string;
  amount_cents: number | null;
};

export function listHeldBudget(
  db: Database,
  params: ListHeldBudgetParams,
): ListHeldBudgetResult[] {
  const sql = `
	SELECT intent.id AS intent_id, intent.state,
	  CASE WHEN intent.state = 'placed'
	    THEN (SELECT coalesce(claim.resolved_total_cents, claim.result_total_cents) FROM plan_order_claims claim
	      WHERE claim.user_id = intent.user_id AND claim.intent_id = intent.id
	        AND (claim.result_kind = 'placed' OR claim.resolution = 'placed'))
	    ELSE coalesce(
	      (SELECT claim.result_total_cents FROM plan_order_claims claim
	        WHERE claim.user_id = intent.user_id AND claim.intent_id = intent.id AND claim.result_kind = 'placed'),
	      (SELECT cart.total_cents FROM plan_order_carts cart
	        WHERE cart.user_id = intent.user_id AND cart.intent_id = intent.id AND cart.cleared_at IS NULL))
	  END AS amount_cents
	FROM plan_order_intents intent
	WHERE intent.user_id = ? AND intent.payer_id = ? AND intent.day = ?
	  AND intent.state IN ('placing', 'uncertain', 'placed')
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.payer_id, params.day]);

  return rows.map((data) => mapArrayToListHeldBudgetResult(data));
}

function mapArrayToListHeldBudgetResult(data: any) {
  const result: ListHeldBudgetResult = {
    intent_id: data[0],
    state: data[1],
    amount_cents: data[2],
  };
  return result;
}
