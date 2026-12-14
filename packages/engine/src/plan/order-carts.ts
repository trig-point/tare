import type { Database } from "better-sqlite3";
import { clearOrderCart } from "../queries/plan-orders/clear-order-cart.ts";
import { insertOrderCart } from "../queries/plan-orders/insert-order-cart.ts";
import { insertOrderCartItem } from "../queries/plan-orders/insert-order-cart-item.ts";
import { listOrderCartItems } from "../queries/plan-orders/list-order-cart-items.ts";
import { selectLatestOrderCart } from "../queries/plan-orders/select-latest-order-cart.ts";
import type { SelectOrderIntentResult } from "../queries/plan-orders/select-order-intent.ts";
import { listPayerNames } from "../queries/plan-payers/list-payer-names.ts";
import {
  cartAllowance,
  outOfPocket,
  remainingOnDay,
  withinLimits,
} from "./order-budget.ts";
import { type IntentState, moveIntent } from "./order-lifecycle.ts";
import { storedPlanSettings } from "./weeks.ts";

export const cartReasons = [
  "over_limit",
  "needs_confirmation",
  "cart_changed",
] as const;
export type CartReason = (typeof cartReasons)[number];

export interface CartContent {
  readonly items: readonly {
    readonly name: string;
    readonly quantity: string;
    readonly price_cents: number;
  }[];
  readonly subtotal_cents: number;
  readonly tip_cents: number;
  readonly total_cents: number;
  readonly restaurant_item_id: number | null;
  readonly restaurant_variant: string | null;
}

export interface StoredCart extends CartContent {
  readonly id: number;
  readonly approved_out_of_pocket_cents: number | null;
  readonly cleared_at: string | null;
}

/** The over-limit reason is left out, so a driver rewording it changes nothing. */
export function sameCart(first: CartContent, second: CartContent): boolean {
  const key = (cart: CartContent) =>
    JSON.stringify([
      cart.items.map((item) => [item.name, item.quantity, item.price_cents]),
      cart.subtotal_cents,
      cart.tip_cents,
      cart.total_cents,
      cart.restaurant_item_id,
      cart.restaurant_variant,
    ]);
  return key(first) === key(second);
}

/** The newest stored cart, cleared or not; it is the current cart when it is not cleared. */
export function latestCart(
  database: Database,
  userId: number,
  intentId: number,
): StoredCart | null {
  const row = selectLatestOrderCart(database, {
    user_id: userId,
    intent_id: intentId,
  });
  if (!row) return null;
  return {
    ...row,
    items: listOrderCartItems(database, { user_id: userId, cart_id: row.id }),
  };
}

/** The table's report-cart rows: the first that applies picks the next state and its reason. */
export function decideCart(facts: {
  withinLimits: boolean;
  needsConfirmation: boolean;
  differsFromStored: boolean;
}): { state: "awaiting_confirm" | "claimable"; reason: CartReason | null } {
  if (!facts.withinLimits)
    return { state: "awaiting_confirm", reason: "over_limit" };
  if (facts.needsConfirmation)
    return { state: "awaiting_confirm", reason: "needs_confirmation" };
  if (facts.differsFromStored)
    return { state: "awaiting_confirm", reason: "cart_changed" };
  return { state: "claimable", reason: null };
}

export interface CartReport {
  state: IntentState;
  /** Null when nothing changed; 5.3 raises the matching question from it. */
  reason: CartReason | null;
  out_of_pocket_cents: number;
  changed: boolean;
}

/**
 * Stores a reported cart and moves the intent as the report cart rows say. An identical current
 * cart writes nothing. Callers hold the write transaction and have checked the window.
 */
export function reportCart(
  database: Database,
  intent: SelectOrderIntentResult,
  cart: CartContent & { over_limit_reason: string | null },
  now: string,
): CartReport {
  const userId = intent.user_id;
  const payer = listPayerNames(database, { user_id: userId }).find(
    (candidate) => candidate.id === intent.payer_id,
  );
  if (!payer) throw new Error("Intent payer is missing");
  const settings = storedPlanSettings(database, userId);
  const remaining = remainingOnDay(
    database,
    userId,
    payer,
    intent.day,
    intent.id,
  );
  const shortfall = outOfPocket(cart.total_cents, remaining);
  const latest = latestCart(database, userId, intent.id);
  const current = latest?.cleared_at === null ? latest : null;
  if (current && sameCart(current, cart))
    return {
      state: intent.state as IntentState,
      reason: null,
      out_of_pocket_cents: shortfall,
      changed: false,
    };
  const decision = decideCart({
    withinLimits: withinLimits(
      cart.total_cents,
      remaining,
      cartAllowance(settings.overage_cap_cents, null),
    ),
    needsConfirmation:
      intent.purpose === "lunch" ||
      settings.auto_order === 0 ||
      intent.changed_after_approval === 1,
    differsFromStored: latest !== null && !sameCart(latest, cart),
  });
  const owner = { user_id: userId, intent_id: intent.id };
  if (current) clearOrderCart(database, { cleared_at: now }, owner);
  const stored = insertOrderCart(database, {
    ...owner,
    subtotal_cents: cart.subtotal_cents,
    tip_cents: cart.tip_cents,
    total_cents: cart.total_cents,
    restaurant_item_id: cart.restaurant_item_id,
    restaurant_variant: cart.restaurant_variant,
    over_limit_reason: cart.over_limit_reason,
    created_at: now,
  });
  if (!stored) throw new Error("Cart insert returned no row");
  cart.items.forEach((item, index) =>
    insertOrderCartItem(database, {
      user_id: userId,
      cart_id: stored.id,
      position: index + 1,
      ...item,
    }),
  );
  moveIntent(database, intent, {
    event: "report_cart",
    to: decision.state,
    at: now,
  });
  return {
    state: decision.state,
    reason: decision.reason,
    out_of_pocket_cents: shortfall,
    changed: true,
  };
}
