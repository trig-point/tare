import type { Database } from "better-sqlite3";
import { listHeldBudget } from "../queries/plan-orders/list-held-budget.ts";
import type { IntentState } from "./order-lifecycle.ts";

/** A same-day cart's amount: the stored total while checkout is under way or unknown, the placed total once placed. */
export interface BudgetCart {
  readonly intent_id: number;
  readonly state: IntentState;
  readonly amount_cents: number;
}

const holdingStates: readonly IntentState[] = [
  "placing",
  "uncertain",
  "placed",
];

/**
 * What a capped payer has left today: its daily amount minus the carts that hold budget,
 * never below zero and leaving out the intent being evaluated. Null for an uncapped payer.
 */
export function remainingBudget(
  dailyCents: number | null,
  carts: readonly BudgetCart[],
  exceptIntentId: number | null,
): number | null {
  if (dailyCents === null) return null;
  const held = carts
    .filter(
      (cart) =>
        cart.intent_id !== exceptIntentId && holdingStates.includes(cart.state),
    )
    .reduce((total, cart) => total + cart.amount_cents, 0);
  return Math.max(0, dailyCents - held);
}

/** The part of a cart's total the remaining budget does not cover; none for an uncapped payer. */
export function outOfPocket(
  totalCents: number,
  remainingCents: number | null,
): number {
  return remainingCents === null ? 0 : Math.max(0, totalCents - remainingCents);
}

/** The overage cap, or the larger out-of-pocket amount the person approved for that exact cart. */
export function cartAllowance(
  overageCapCents: number,
  approvedOutOfPocketCents: number | null,
): number {
  return Math.max(overageCapCents, approvedOutOfPocketCents ?? 0);
}

/** An uncapped payer is always within limits. */
export function withinLimits(
  totalCents: number,
  remainingCents: number | null,
  allowanceCents: number,
): boolean {
  return (
    remainingCents === null ||
    outOfPocket(totalCents, remainingCents) <= allowanceCents
  );
}

/**
 * What the payer has left on the intent's own day, from the stored carts and placed totals of its
 * other intents. A holding intent with no total is an integrity error, never zero.
 */
export function remainingOnDay(
  database: Database,
  userId: number,
  payer: { readonly id: number; readonly daily_cents: number | null },
  day: string,
  exceptIntentId: number,
): number | null {
  const carts = listHeldBudget(database, {
    user_id: userId,
    payer_id: payer.id,
    day,
  })
    .filter((row) => row.intent_id !== exceptIntentId)
    .map((row) => {
      if (row.amount_cents === null)
        throw new Error(`Intent ${row.intent_id} holds budget without a total`);
      return {
        intent_id: row.intent_id,
        state: row.state as IntentState,
        amount_cents: row.amount_cents,
      };
    });
  return remainingBudget(payer.daily_cents, carts, exceptIntentId);
}
