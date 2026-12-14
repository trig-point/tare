import type { Database } from "better-sqlite3";
import { OperationError } from "../operations/registry.ts";
import { setOrderIntentState } from "../queries/plan-orders/set-order-intent-state.ts";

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

/** Callers hold the write transaction and advance the week revision. */
export function cancelIntent(
  database: Database,
  intent: StoredIntentState,
  cancelledAt: string,
) {
  assertTransition(intent.state, "cancel", "cancelled");
  setOrderIntentState(
    database,
    {
      state: "cancelled",
      changed_after_approval: intent.changed_after_approval,
      cancelled_at: cancelledAt,
    },
    { user_id: intent.user_id, id: intent.id },
  );
}

/**
 * Callers hold the write transaction and advance the week revision. A change after approval
 * marks the intent so its next cart needs confirmation; a failed report keeps the mark it had.
 */
export function returnToApproved(
  database: Database,
  intent: StoredIntentState,
  event: "change_intent" | "day_change" | "report_failed",
) {
  assertTransition(intent.state, event, "approved");
  setOrderIntentState(
    database,
    {
      state: "approved",
      changed_after_approval:
        event === "report_failed" ? intent.changed_after_approval : 1,
      cancelled_at: null,
    },
    { user_id: intent.user_id, id: intent.id },
  );
}

/** Callers hold the write transaction and record the intent as covered by the week's approval. */
export function approveIntent(database: Database, intent: StoredIntentState) {
  assertTransition(intent.state, "week_approval", "approved");
  setOrderIntentState(
    database,
    { state: "approved", changed_after_approval: 0, cancelled_at: null },
    { user_id: intent.user_id, id: intent.id },
  );
}
