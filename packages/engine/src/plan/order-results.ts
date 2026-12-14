import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { OperationError } from "../operations/registry.ts";
import { selectClaimByMutation } from "../queries/plan-orders/select-claim-by-mutation.ts";
import { selectClaimByResolveMutation } from "../queries/plan-orders/select-claim-by-resolve-mutation.ts";
import { selectLatestClaim } from "../queries/plan-orders/select-latest-claim.ts";
import { selectOrderCart } from "../queries/plan-orders/select-order-cart.ts";
import { setClaimResolution } from "../queries/plan-orders/set-claim-resolution.ts";
import { setClaimResult } from "../queries/plan-orders/set-claim-result.ts";
import { cartAllowance, outOfPocket, remainingOnDay } from "./order-budget.ts";
import {
  assertRestaurantReference,
  type CartContent,
  type CartReason,
  intentPayer,
  reportCart,
} from "./order-carts.ts";
import {
  type ClaimRow,
  type ClaimView,
  claimView,
  requireIntent,
} from "./order-claims.ts";
import {
  type IntentState,
  moveIntent,
  type Resolution,
} from "./order-lifecycle.ts";
import { storedPlanSettings } from "./weeks.ts";

export type DriverResult =
  | {
      kind: "placed";
      total_cents: number;
      out_of_pocket_cents: number;
      external_order_id: string;
    }
  | { kind: "failed"; reason: string }
  | {
      kind: "cart_changed";
      cart: CartContent & { over_limit_reason: string | null };
    };

export interface ResultOutcome {
  /** False when the claim already had a result or a resolution; nothing was written. */
  applied: boolean;
  intent_id: number;
  state: IntentState;
  /** Why a checkout cart moved the intent; null for every other result. */
  reason: CartReason | null;
  claim: ClaimView;
}

const noFields = {
  result_total_cents: null,
  result_out_of_pocket_cents: null,
  overage_cents: null,
  external_order_id: null,
  failure_reason: null,
};

/** Each result kind writes only its own fields; the table's checks do not forbid the others. */
function resultColumns(result: DriverResult, overage: number, at: string) {
  switch (result.kind) {
    case "placed":
      return {
        ...noFields,
        result_kind: "placed",
        result_total_cents: result.total_cents,
        result_out_of_pocket_cents: result.out_of_pocket_cents,
        overage_cents: overage,
        external_order_id: result.external_order_id,
        result_at: at,
      };
    case "failed":
      return {
        ...noFields,
        result_kind: "failed",
        failure_reason: result.reason,
        result_at: at,
      };
    case "cart_changed":
      return { ...noFields, result_kind: "cart_changed", result_at: at };
  }
}

/**
 * Applies a driver result to the claim named by its mutation id. The claim is read before any
 * intent state, so a retry for an old claim never lands on a newer attempt, and the first result
 * wins. Callers hold the write transaction.
 */
export function reportResult(
  database: Database,
  person: Person,
  input: { intent_id: number; mutation_id: string; result: DriverResult },
  now: Date,
): ResultOutcome {
  const userId = person.id;
  const [claim] = selectClaimByMutation(database, {
    user_id: userId,
    mutation_id: input.mutation_id,
  });
  if (!claim) throw new OperationError(404, "not_found");
  if (claim.intent_id !== input.intent_id)
    throw new OperationError(409, "mutation_conflict");
  const intent = requireIntent(database, userId, claim.intent_id);
  const outcome = (
    applied: boolean,
    reason: CartReason | null,
  ): ResultOutcome => {
    const [stored] = selectClaimByMutation(database, {
      user_id: userId,
      mutation_id: input.mutation_id,
    });
    if (!stored) throw new Error("Claim is missing");
    return {
      applied,
      intent_id: intent.id,
      state: requireIntent(database, userId, intent.id).state as IntentState,
      reason,
      claim: claimView(database, userId, stored, now),
    };
  };
  if (claim.result_kind !== null || claim.resolution !== null)
    return outcome(false, null);

  const { result } = input;
  const at = now.toISOString();
  // The claim's own window end decides, so the job having run or not makes no difference.
  const open = now.getTime() < Date.parse(claim.window_end);
  let overage = 0;
  if (result.kind === "placed") {
    const [cart] = selectOrderCart(database, {
      user_id: userId,
      id: claim.cart_id,
    });
    if (!cart) throw new Error("Claim cart is missing");
    const remaining = remainingOnDay(
      database,
      userId,
      intentPayer(database, userId, intent.payer_id),
      intent.day,
      intent.id,
    );
    overage = Math.max(
      0,
      outOfPocket(result.total_cents, remaining) -
        cartAllowance(
          storedPlanSettings(database, userId).overage_cap_cents,
          cart.approved_out_of_pocket_cents,
        ),
    );
  }
  const stored = setClaimResult(database, resultColumns(result, overage, at), {
    user_id: userId,
    id: claim.id,
  });
  if (stored.changes !== 1) throw new Error("Claim result was not stored");

  if (result.kind === "placed") {
    moveIntent(database, intent, {
      event: "report_placed",
      to: overage === 0 ? "placed" : "uncertain",
      at,
    });
    return outcome(true, null);
  }
  if (result.kind === "failed") {
    moveIntent(database, intent, {
      event: "report_failed",
      to: intent.state === "placing" && open ? "approved" : "failed",
      at,
    });
    return outcome(true, null);
  }
  if (intent.state !== "placing" || !open) {
    moveIntent(database, intent, {
      event: "report_cart_changed",
      to: "failed",
      at,
    });
    return outcome(true, null);
  }
  assertRestaurantReference(
    database,
    userId,
    intent.purpose,
    result.cart.restaurant_item_id,
    result.cart.restaurant_variant,
  );
  const report = reportCart(
    database,
    intent,
    result.cart,
    at,
    "report_cart_changed",
  );
  return outcome(true, report.reason);
}

const resolutionMoves = {
  placed: { event: "resolve_placed", to: "placed" },
  not_placed: { event: "resolve_not_placed", to: "failed" },
  abandoned: { event: "resolve_abandoned", to: "cancelled" },
} as const;

/** `placed` needs the person's total; the other outcomes carry none. */
export type ResolveChoice =
  | { outcome: "placed"; total_cents: number }
  | { outcome: Exclude<Resolution, "placed">; total_cents: null };

export interface ResolveOutcome {
  intent_id: number;
  state: IntentState;
  claim: ClaimView;
}

/**
 * Resolves an `uncertain` intent from the person's word, never touching the driver's result.
 * The mutation id is null for the answer path, which has none. A replay with the same id and the
 * same outcome returns the stored resolution. Callers hold the write transaction.
 */
export function resolveUncertain(
  database: Database,
  userId: number,
  input: {
    intent_id: number;
    mutation_id: string | null;
    answeringQuestionId?: number | null;
  } & ResolveChoice,
  now: Date,
): ResolveOutcome {
  const view = (claim: ClaimRow): ResolveOutcome => ({
    intent_id: input.intent_id,
    state: requireIntent(database, userId, input.intent_id)
      .state as IntentState,
    claim: claimView(database, userId, claim, now),
  });
  if (input.mutation_id !== null) {
    const [replayed] = selectClaimByResolveMutation(database, {
      user_id: userId,
      resolve_mutation_id: input.mutation_id,
    });
    if (replayed) {
      if (
        replayed.intent_id !== input.intent_id ||
        replayed.resolution !== input.outcome ||
        replayed.resolved_total_cents !== input.total_cents
      )
        throw new OperationError(409, "mutation_conflict");
      return view(replayed);
    }
  }
  const intent = requireIntent(database, userId, input.intent_id);
  const move = resolutionMoves[input.outcome];
  const at = now.toISOString();
  moveIntent(database, intent, {
    event: move.event,
    to: move.to,
    at,
    answeringQuestionId: input.answeringQuestionId,
  });
  const claim = selectLatestClaim(database, {
    user_id: userId,
    intent_id: intent.id,
  });
  if (!claim) throw new Error("Uncertain intent has no claim");
  const stored = setClaimResolution(
    database,
    {
      resolution: input.outcome,
      resolved_total_cents: input.total_cents,
      resolved_at: at,
      resolve_mutation_id: input.mutation_id,
    },
    { user_id: userId, id: claim.id },
  );
  if (stored.changes !== 1) throw new OperationError(409, "mutation_conflict");
  const resolved = selectLatestClaim(database, {
    user_id: userId,
    intent_id: intent.id,
  });
  if (!resolved) throw new Error("Claim is missing");
  return view(resolved);
}
