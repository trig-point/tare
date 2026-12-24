import type { Database } from "better-sqlite3";
import { OperationError } from "../operations/registry.ts";
import { clearOrderCart } from "../queries/plan-orders/clear-order-cart.ts";
import { insertEmptyRestaurantVariant } from "../queries/plan-orders/insert-empty-restaurant-variant.ts";
import { insertOrderCart } from "../queries/plan-orders/insert-order-cart.ts";
import { insertOrderCartItem } from "../queries/plan-orders/insert-order-cart-item.ts";
import { listOrderCartItems } from "../queries/plan-orders/list-order-cart-items.ts";
import { selectLatestOrderCart } from "../queries/plan-orders/select-latest-order-cart.ts";
import type { SelectOrderIntentResult } from "../queries/plan-orders/select-order-intent.ts";
import { selectRestaurantVariant } from "../queries/plan-orders/select-restaurant-variant.ts";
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
  readonly distance_miles: number | null;
  /** The part of tip_cents added for bad weather. */
  readonly weather_extra_cents: number | null;
}

export interface StoredCart extends CartContent {
  readonly id: number;
  readonly approved_out_of_pocket_cents: number | null;
  readonly cleared_at: string | null;
}

/** The over-limit reason, distance and weather extra are left out: none changes what is bought or paid. */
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

/** The intent's payer by id, archived payers included, so a late result still finds it. */
export function intentPayer(
  database: Database,
  userId: number,
  payerId: number,
) {
  const payer = listPayerNames(database, { user_id: userId }).find(
    (candidate) => candidate.id === payerId,
  );
  if (!payer) throw new Error("Intent payer is missing");
  return payer;
}

/** A restaurant item and variant go together, only on lunch, and must be the owner's and not gone. */
export function assertRestaurantReference(
  database: Database,
  userId: number,
  purpose: string,
  itemId: number | null,
  variant: string | null,
) {
  if (itemId === null || variant === null) return;
  if (purpose !== "lunch")
    throw new OperationError(400, "restaurant_item_on_groceries");
  // An import with no price or nutrition writes no variant row, yet the picks list offers "".
  if (variant === "")
    insertEmptyRestaurantVariant(database, {
      user_id: userId,
      item_id: itemId,
    });
  if (
    selectRestaurantVariant(database, {
      user_id: userId,
      item_id: itemId,
      variant,
    }).length === 0
  )
    throw new OperationError(404, "restaurant_item_not_found");
}

export interface CartReport {
  state: IntentState;
  /** Null when nothing changed; the caller asks the person the matching question. */
  reason: CartReason | null;
  out_of_pocket_cents: number;
  changed: boolean;
}

/**
 * Stores a reported cart and moves the intent as the report cart rows say; a checkout cart from
 * a `placing` intent uses the `report_cart_changed` rows. Precondition for a plain report: the
 * intent is approved, awaiting confirmation or claimable and its window is open. An identical
 * current cart writes nothing, except that a checkout cart returns the intent to claimable
 * when it is still within limits. Callers hold the write transaction and have checked the window.
 */
export function reportCart(
  database: Database,
  intent: SelectOrderIntentResult,
  cart: CartContent & { over_limit_reason: string | null },
  now: string,
  event: "report_cart" | "report_cart_changed" = "report_cart",
): CartReport {
  const userId = intent.user_id;
  const payer = intentPayer(database, userId, intent.payer_id);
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
  if (current && sameCart(current, cart)) {
    if (event === "report_cart")
      return {
        state: intent.state as IntentState,
        reason: null,
        out_of_pocket_cents: shortfall,
        changed: false,
      };
    const within = withinLimits(
      cart.total_cents,
      remaining,
      cartAllowance(
        settings.overage_cap_cents,
        current.approved_out_of_pocket_cents,
      ),
    );
    const state = within ? "claimable" : "awaiting_confirm";
    moveIntent(database, intent, { event, to: state, at: now });
    return {
      state,
      reason: within ? null : "over_limit",
      out_of_pocket_cents: shortfall,
      changed: false,
    };
  }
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
    distance_miles: cart.distance_miles,
    weather_extra_cents: cart.weather_extra_cents,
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
  moveIntent(database, intent, { event, to: decision.state, at: now });
  return {
    state: decision.state,
    reason: decision.reason,
    out_of_pocket_cents: shortfall,
    changed: true,
  };
}
