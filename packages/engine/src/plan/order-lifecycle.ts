import type { Database } from "better-sqlite3";
import { OperationError } from "../operations/registry.ts";
import { clearOrderCart } from "../queries/plan-orders/clear-order-cart.ts";
import { setOrderIntentState } from "../queries/plan-orders/set-order-intent-state.ts";
import { supersedeOrderQuestions } from "../queries/plan-orders/supersede-order-questions.ts";

export const intentStates = [
  "unapproved",
  "approved",
  "awaiting_confirm",
  "claimable",
  "placing",
  "placed",
  "failed",
  "uncertain",
  "cancelled",
] as const;
export type IntentState = (typeof intentStates)[number];
export const resultKinds = ["placed", "failed", "cart_changed"] as const;
export const resolutions = ["placed", "not_placed", "abandoned"] as const;
export type Resolution = (typeof resolutions)[number];
type StateOrNone = IntentState | "none";

const beforeCart: IntentState[] = [
  "unapproved",
  "approved",
  "awaiting_confirm",
  "claimable",
];
const cartReports: IntentState[] = ["awaiting_confirm", "claimable"];

/** The order intent lifecycle table: for each event, the next states it can reach from each state. A guard picks among them. */
const lifecycle: Record<string, Partial<Record<StateOrNone, StateOrNone[]>>> = {
  add_intent: { none: ["unapproved", "approved"] },
  toss_up_yes: { none: ["approved"] },
  week_approval: { unapproved: ["approved"] },
  change_intent: {
    unapproved: ["unapproved"],
    approved: ["approved"],
    awaiting_confirm: ["approved"],
  },
  day_change: {
    none: ["none"],
    unapproved: ["unapproved"],
    approved: ["approved"],
    awaiting_confirm: ["approved"],
  },
  move_delivery: {
    approved: ["approved"],
    awaiting_confirm: ["approved"],
    claimable: ["approved"],
  },
  cancel: Object.fromEntries(beforeCart.map((state) => [state, ["cancelled"]])),
  report_cart: Object.fromEntries(
    (["approved", "awaiting_confirm", "claimable"] as const).map((state) => [
      state,
      cartReports,
    ]),
  ),
  confirm_yes: { awaiting_confirm: cartReports },
  approve_once: { awaiting_confirm: cartReports },
  decline: { awaiting_confirm: ["cancelled"] },
  claim: { claimable: ["placing", "awaiting_confirm"] },
  report_placed: {
    placing: ["placed", "uncertain"],
    uncertain: ["placed", "uncertain"],
  },
  report_failed: { placing: ["approved", "failed"], uncertain: ["failed"] },
  report_cart_changed: {
    placing: [...cartReports, "failed"],
    uncertain: ["failed"],
  },
  window_closes_no_result: { placing: ["uncertain"] },
  window_closes: Object.fromEntries(
    beforeCart.map((state) => [state, ["cancelled"]]),
  ),
  resolve_placed: { uncertain: ["placed"] },
  resolve_not_placed: { uncertain: ["failed"] },
  resolve_abandoned: { uncertain: ["cancelled"] },
};

export type IntentEvent = keyof typeof lifecycle;

/** The day's lunch intent is the one that is not placed, failed or cancelled. */
export const isLiveState = (state: string) =>
  !["placed", "failed", "cancelled"].includes(state);

/** A day that stops being a lunch day cannot take its live intent with it; the person cancels first. */
export function refuseLeavingLunch(state: string): never {
  throw new OperationError(
    409,
    lifecycle.cancel?.[state as StateOrNone]
      ? "lunch_intent_live"
      : "order_in_progress",
  );
}

/** True when a closed window can move an intent in this state: the `window_closes` and `window_closes_no_result` rows. */
export const windowCanClose = (state: string) =>
  ["window_closes", "window_closes_no_result"].some(
    (event) => (lifecycle[event]?.[state as StateOrNone]?.length ?? 0) > 0,
  );

export function assertDayChangeAllowed(state: string) {
  if (!lifecycle.day_change?.[state as StateOrNone])
    throw new OperationError(409, "order_in_progress");
}

export function assertTransition(from: string, event: string, to: string) {
  if (
    !(lifecycle[event]?.[from as StateOrNone] ?? []).includes(to as IntentState)
  )
    throw new OperationError(409, "order_transition_not_allowed");
}

interface StoredIntentState {
  id: number;
  user_id: number;
  state: string;
  changed_after_approval: number;
}

export const orderQuestionKinds = [
  "confirm_order",
  "order_over_limit",
  "order_uncertain",
] as const;
/** The `subject_ref` every order question for an intent carries. */
export const orderQuestionSubject = (intentId: number) => String(intentId);

export interface IntentMove {
  readonly event: IntentEvent;
  readonly to: IntentState;
  /** ISO instant of the move. */
  readonly at: string;
  /** The question this move answers; it stays open for the answer to close. */
  readonly answeringQuestionId?: number | null;
}

/**
 * The one writer of intent state. It asserts the table row, stamps `cancelled_at`, sets the
 * changed-after-approval mark only when a change lands in `approved` and clears it only on week
 * approval, clears the cart when the intent returns to `approved`, and supersedes the order
 * questions a non-answer exit or in-place change leaves open. Callers hold the write
 * transaction. The week revision stays with the caller.
 */
export function moveIntent(
  database: Database,
  intent: StoredIntentState,
  move: IntentMove,
) {
  assertTransition(intent.state, move.event, move.to);
  const marked =
    move.to === "approved" &&
    (move.event === "change_intent" ||
      move.event === "day_change" ||
      move.event === "move_delivery");
  setOrderIntentState(
    database,
    {
      state: move.to,
      changed_after_approval: marked
        ? 1
        : move.event === "week_approval"
          ? 0
          : intent.changed_after_approval,
      cancelled_at: move.to === "cancelled" ? move.at : null,
    },
    { user_id: intent.user_id, id: intent.id },
  );
  const where = { user_id: intent.user_id, intent_id: intent.id };
  if (move.to === "approved")
    clearOrderCart(database, { cleared_at: move.at }, where);
  if (
    intent.state === "awaiting_confirm" ||
    intent.state === "uncertain" ||
    move.to === "cancelled"
  )
    supersedeOrderQuestions(
      database,
      { now: move.at },
      {
        user_id: intent.user_id,
        subject_ref: orderQuestionSubject(intent.id),
        // Question ids start at 1, so 0 matches none.
        except_id: move.answeringQuestionId ?? 0,
      },
    );
}

export const cancelIntent = (
  database: Database,
  intent: StoredIntentState,
  at: string,
) => moveIntent(database, intent, { event: "cancel", to: "cancelled", at });

/** A change after approval marks the intent so its next cart needs confirmation; a failed report keeps the mark it had. */
export const returnToApproved = (
  database: Database,
  intent: StoredIntentState,
  event: "change_intent" | "day_change" | "report_failed",
  at: string,
) => moveIntent(database, intent, { event, to: "approved", at });

/** Records the intent as covered by the week's approval. */
export const approveIntent = (
  database: Database,
  intent: StoredIntentState,
  at: string,
) =>
  moveIntent(database, intent, { event: "week_approval", to: "approved", at });
