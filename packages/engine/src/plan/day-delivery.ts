import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { OperationError } from "../operations/registry.ts";
import { supersedeLunchQuestions } from "../queries/plan-lunch/supersede-lunch-questions.ts";
import { listOrderIntents } from "../queries/plan-orders/list-order-intents.ts";
import { updateOrderIntent } from "../queries/plan-orders/update-order-intent.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { setPlanWeekDay } from "../queries/plan-weeks/set-plan-week-day.ts";
import { intentPayer } from "./order-carts.ts";
import { isLiveState, moveIntent } from "./order-lifecycle.ts";
import { assertWindowOpen, windowInstants } from "./order-window.ts";
import { assertPlacement } from "./orders.ts";
import {
  type deliveryLabels,
  type payerChannels,
  payerRejection,
  readPayers,
  type StoredPayer,
} from "./payers.ts";
import { weekdayOf } from "./weeks.ts";

type Delivery = (typeof deliveryLabels)[number];

/**
 * Moves one day's orders between home and work delivery, keeping each intent's id. Any refusal
 * throws, so the caller's write transaction leaves every order as it was.
 */
export function moveDayDelivery(
  database: Database,
  person: Pick<Person, "id" | "timezone" | "day_start_hour">,
  now: Date,
  weekId: number,
  input: { day: string; delivery: Delivery; payer?: string },
) {
  const { day, delivery } = input;
  const intents = listOrderIntents(database, {
    user_id: person.id,
    week_id: weekId,
  }).filter((intent) => intent.day === day);
  if (
    intents.some(
      (intent) => intent.state === "placing" || intent.state === "uncertain",
    )
  )
    throw new OperationError(409, "order_in_progress");

  const deliveryOf = (payerId: number) =>
    intentPayer(database, person.id, payerId).delivery;
  const payers = readPayers(database, person.id);
  const named = input.payer?.trim().toLowerCase();
  let namedUsed = false;
  const pick = (
    purpose: (typeof payerChannels)[number],
    startMinute: number,
    endMinute: number,
  ): StoredPayer => {
    assertWindowOpen(person, day, startMinute, endMinute, now);
    const candidates = payers.filter(
      (payer) =>
        payer.delivery === delivery &&
        !payerRejection(payer, purpose, weekdayOf(day), startMinute, endMinute),
    );
    const [only] = candidates;
    if (!only) throw new OperationError(409, "ask_agent_to_add_payer");
    const chosen =
      candidates.length === 1
        ? only
        : candidates.find((payer) => payer.name.toLowerCase() === named);
    if (!chosen) throw new OperationError(409, "payer_choice_required");
    namedUsed ||= chosen.name.toLowerCase() === named;
    return chosen;
  };

  const live = intents.filter((intent) => isLiveState(intent.state));
  const moved = new Set<number>();
  let lunchPayer: StoredPayer | null = null;
  // One at a time, so a capped payer's daily amount counts the orders already moved to it.
  for (const intent of live) {
    if (deliveryOf(intent.payer_id) === delivery) continue;
    const purpose = intent.purpose as (typeof payerChannels)[number];
    const payer = pick(purpose, intent.start_minute, intent.end_minute);
    assertPlacement(database, person, now, {
      day,
      purpose,
      payer,
      startMinute: intent.start_minute,
      endMinute: intent.end_minute,
      estimateCents: intent.estimate_cents,
      exceptId: intent.id,
    });
    updateOrderIntent(
      database,
      {
        payer_id: payer.id,
        start_minute: intent.start_minute,
        end_minute: intent.end_minute,
        estimate_cents: intent.estimate_cents,
      },
      { user_id: person.id, id: intent.id },
    );
    moveIntent(database, intent, {
      event: "move_delivery",
      to: "approved",
      at: now.toISOString(),
    });
    moved.add(intent.id);
    if (purpose === "lunch") lunchPayer = payer;
  }

  const stored = listPlanWeekDays(database, {
    user_id: person.id,
    week_id: weekId,
  }).find((row) => row.day === day);
  if (!stored) throw new Error("Week day is missing");
  let storedPayer: string | null = null;
  if (
    stored.lunch_payer_id !== null &&
    (stored.budget_use === "lunch" || stored.budget_use === "toss_up") &&
    !intents.some(
      (intent) => intent.purpose === "lunch" && intent.state === "placed",
    ) &&
    deliveryOf(stored.lunch_payer_id) !== delivery
  ) {
    const start = stored.lunch_start_minute as number;
    const end = stored.lunch_end_minute as number;
    // An ended lunch window does not hold back the day's other live orders.
    if (
      !lunchPayer &&
      (live.length === 0 || now < windowInstants(person, day, start, end).end)
    )
      lunchPayer = pick("lunch", start, end);
    if (lunchPayer) {
      setPlanWeekDay(
        database,
        {
          free: stored.free,
          budget_use: stored.budget_use,
          lunch_payer_id: lunchPayer.id,
          lunch_start_minute: start,
          lunch_end_minute: end,
          lunch_estimate_cents: stored.lunch_estimate_cents,
        },
        { user_id: person.id, week_id: weekId, day },
      );
      supersedeLunchQuestions(
        database,
        { now: now.toISOString() },
        { user_id: person.id, subject_ref: day },
      );
      storedPayer = lunchPayer.name;
    }
  }

  if (moved.size === 0 && storedPayer === null)
    throw new OperationError(409, "nothing_to_move");
  // A name that no order took would otherwise be ignored without a word.
  if (named !== undefined && !namedUsed)
    throw new OperationError(409, "payer_not_allowed");
  return {
    moved,
    stayed: new Set(
      intents
        .filter(
          (intent) =>
            !moved.has(intent.id) &&
            (isLiveState(intent.state) || intent.state === "placed"),
        )
        .map((intent) => intent.id),
    ),
    lunchPayer: storedPayer,
  };
}
