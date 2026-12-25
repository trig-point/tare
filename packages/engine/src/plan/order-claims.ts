import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { OperationError } from "../operations/registry.ts";
import { insertOrderClaim } from "../queries/plan-orders/insert-order-claim.ts";
import {
  type SelectClaimByMutationResult,
  selectClaimByMutation,
} from "../queries/plan-orders/select-claim-by-mutation.ts";
import { selectOrderCart } from "../queries/plan-orders/select-order-cart.ts";
import {
  type SelectOrderIntentResult,
  selectOrderIntent,
} from "../queries/plan-orders/select-order-intent.ts";
import {
  cartAllowance,
  outOfPocket,
  remainingOnDay,
  withinLimits,
} from "./order-budget.ts";
import { cartLines, intentPayer, latestCart } from "./order-carts.ts";
import {
  assertTransition,
  type IntentState,
  moveIntent,
  type Resolution,
  type resultKinds,
} from "./order-lifecycle.ts";
import { windowInstants, windowOpenNow } from "./order-window.ts";
import { payerCards, payerKey } from "./payer-cards.ts";
import type { deliveryLabels } from "./payers.ts";
import { storedPlanSettings } from "./weeks.ts";

export type ClaimRow = SelectClaimByMutationResult;

export function requireIntent(
  database: Database,
  userId: number,
  id: number,
): SelectOrderIntentResult {
  const [intent] = selectOrderIntent(database, { user_id: userId, id });
  if (!intent) throw new OperationError(404, "not_found");
  return intent;
}

/** The stored cart with its items and the over-limit reason the driver gave. */
export function cartView(database: Database, userId: number, cartId: number) {
  const [cart] = selectOrderCart(database, { user_id: userId, id: cartId });
  if (!cart) throw new Error("Cart is missing");
  return {
    ...cartLines(database, userId, cartId),
    subtotal_cents: cart.subtotal_cents,
    tip_cents: cart.tip_cents,
    total_cents: cart.total_cents,
    restaurant_item_id: cart.restaurant_item_id,
    restaurant_variant: cart.restaurant_variant,
    over_limit_reason: cart.over_limit_reason,
    distance_miles: cart.distance_miles ?? null,
    weather_extra_cents: cart.weather_extra_cents ?? null,
  };
}

/** The claim as the driver and the person see it: the receipt, the stored result and resolution, and whether checkout is void. */
export function claimView(
  database: Database,
  userId: number,
  claim: ClaimRow,
  now: Date,
) {
  return {
    mutation_id: claim.mutation_id,
    cart: cartView(database, userId, claim.cart_id),
    payer: claim.payer_label,
    delivery: claim.delivery_label as (typeof deliveryLabels)[number],
    card_id: claim.card_id,
    window_end: claim.window_end,
    expired: now.getTime() >= Date.parse(claim.window_end),
    result:
      claim.result_kind === null
        ? null
        : {
            kind: claim.result_kind as (typeof resultKinds)[number],
            total_cents: claim.result_total_cents,
            out_of_pocket_cents: claim.result_out_of_pocket_cents,
            overage_cents: claim.overage_cents,
            external_order_id: claim.external_order_id,
            failure_reason: claim.failure_reason,
            at: claim.result_at,
          },
    resolution:
      claim.resolution === null
        ? null
        : {
            outcome: claim.resolution as Resolution,
            total_cents: claim.resolved_total_cents,
            at: claim.resolved_at,
          },
  };
}

export type ClaimView = ReturnType<typeof claimView>;

export interface ClaimOutcome {
  intent_id: number;
  state: IntentState;
  over_limit: boolean;
  /** Set only when over the limit. */
  out_of_pocket_cents: number | null;
  claim: ClaimView | null;
}

/**
 * Claims a claimable intent for checkout. The owner's mutation id is looked up first, so a retry
 * returns the first claim whatever the window or state is by then. An over-limit cart writes no claim.
 */
export function claimOrder(
  database: Database,
  person: Person,
  input: { intent_id: number; mutation_id: string },
  now: Date,
): ClaimOutcome {
  const userId = person.id;
  const [existing] = selectClaimByMutation(database, {
    user_id: userId,
    mutation_id: input.mutation_id,
  });
  if (existing) {
    if (existing.intent_id !== input.intent_id)
      throw new OperationError(409, "mutation_conflict");
    return {
      intent_id: input.intent_id,
      state: requireIntent(database, userId, input.intent_id)
        .state as IntentState,
      over_limit: false,
      out_of_pocket_cents: null,
      claim: claimView(database, userId, existing, now),
    };
  }
  const intent = requireIntent(database, userId, input.intent_id);
  if (intent.state === "placing")
    throw new OperationError(409, "order_claimed");
  assertTransition(intent.state, "claim", "placing");
  if (
    !windowOpenNow(
      person,
      intent.day,
      intent.start_minute,
      intent.end_minute,
      now,
    )
  )
    throw new OperationError(409, "order_window_closed");
  const cart = latestCart(database, userId, intent.id);
  if (!cart || cart.cleared_at !== null)
    throw new Error("Claimable intent has no current cart");
  const payer = intentPayer(database, userId, intent.payer_id);
  const card = payerCards(database, userId).get(payerKey(payer.name));
  // Before the over-limit move, so a refused claim writes nothing and stays claimable.
  if (card && !card.listed) throw new OperationError(409, "payer_card_missing");
  const settings = storedPlanSettings(database, userId);
  const remaining = remainingOnDay(
    database,
    userId,
    payer,
    intent.day,
    intent.id,
  );
  const shortfall = outOfPocket(cart.total_cents, remaining);
  const at = now.toISOString();
  const within = withinLimits(
    cart.total_cents,
    remaining,
    cartAllowance(
      settings.overage_cap_cents,
      cart.approved_out_of_pocket_cents,
    ),
  );
  if (!within) {
    moveIntent(database, intent, {
      event: "claim",
      to: "awaiting_confirm",
      at,
    });
    return {
      intent_id: intent.id,
      state: "awaiting_confirm",
      over_limit: true,
      out_of_pocket_cents: shortfall,
      claim: null,
    };
  }
  insertOrderClaim(database, {
    user_id: userId,
    intent_id: intent.id,
    cart_id: cart.id,
    mutation_id: input.mutation_id,
    payer_label: payer.name,
    delivery_label: payer.delivery,
    card_id: card?.card_id ?? null,
    window_end: windowInstants(
      person,
      intent.day,
      intent.start_minute,
      intent.end_minute,
    ).end.toISOString(),
    claimed_at: at,
  });
  moveIntent(database, intent, { event: "claim", to: "placing", at });
  const [claim] = selectClaimByMutation(database, {
    user_id: userId,
    mutation_id: input.mutation_id,
  });
  if (!claim) throw new Error("Claim insert stored no row");
  return {
    intent_id: intent.id,
    state: "placing",
    over_limit: false,
    out_of_pocket_cents: null,
    claim: claimView(database, userId, claim, now),
  };
}
