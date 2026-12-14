import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { OperationError } from "../operations/registry.ts";
import { insertOrderLine } from "../queries/plan-orders/insert-order-line.ts";
import { listOrderIntents } from "../queries/plan-orders/list-order-intents.ts";
import { listOrderLines } from "../queries/plan-orders/list-order-lines.ts";
import { selectLiveLunchIntent } from "../queries/plan-orders/select-live-lunch-intent.ts";
import { selectOrderIntent } from "../queries/plan-orders/select-order-intent.ts";
import { sumDayEstimates } from "../queries/plan-orders/sum-day-estimates.ts";
import { updateOrderIntent } from "../queries/plan-orders/update-order-intent.ts";
import { listPayerNames } from "../queries/plan-payers/list-payer-names.ts";
import { cents, formatClock } from "./clock.ts";
import {
  assertDayChangeAllowed,
  intentStates,
  refuseLeavingLunch,
  returnToApproved,
} from "./order-lifecycle.ts";
import { assertWindowOpen } from "./order-window.ts";
import {
  type DayLunch,
  deliveryLabels,
  payerChannels,
  payerRejection,
  readPayers,
  type StoredPayer,
} from "./payers.ts";
import {
  findWeekByDay,
  storedPlanSettings,
  weekdayOf,
  weekEnd,
} from "./weeks.ts";

export const freshnessClasses = ["staple", "frozen", "fresh"] as const;
const maxLines = 60;

// 60 lines of these lengths stay under the 64 KiB MCP request limit even with every character escaped.
export const lineInput = zod
  .strictObject({
    name: zod.string().trim().min(1).max(80),
    quantity: zod.string().trim().min(1).max(40),
    estimate_cents: zod.number().int().min(0).max(1_000_000),
    freshness: zod.enum(freshnessClasses),
    keep_days: zod.number().int().min(1).max(60).optional(),
    freeze_on_arrival: zod.boolean().optional(),
  })
  .refine(
    (line) =>
      (line.freshness === "fresh") === (line.keep_days !== undefined) &&
      (line.freshness === "fresh" || !line.freeze_on_arrival),
  );
export const linesInput = zod.array(lineInput).min(1).max(maxLines);
export type LineInput = zod.output<typeof lineInput>;

const lineSchema = zod.strictObject({
  position: zod.number().int(),
  name: zod.string(),
  quantity: zod.string(),
  estimate_cents: zod.number().int(),
  freshness: zod.enum(freshnessClasses),
  keep_days: zod.number().int().nullable(),
  freeze_on_arrival: zod.boolean(),
});
export const intentSchema = zod.strictObject({
  id: zod.number().int(),
  day: zod.iso.date(),
  purpose: zod.enum(payerChannels),
  payer: zod.string(),
  delivery: zod.enum(deliveryLabels),
  window: zod.strictObject({ start: zod.string(), end: zod.string() }),
  estimate_cents: zod.number().int(),
  cap_cents: zod.number().int().nullable(),
  state: zod.enum(intentStates),
  changed_after_approval: zod.boolean(),
  cancelled_at: zod.string().nullable(),
  lines: zod.array(lineSchema),
});

/** A week's intents with their lines. The delivery label and cap come from the stored payer and current settings. */
export function weekIntentViews(
  database: Database,
  userId: number,
  weekId: number,
): zod.output<typeof intentSchema>[] {
  const overage = storedPlanSettings(database, userId).overage_cap_cents;
  const payers = new Map(
    listPayerNames(database, { user_id: userId }).map((payer) => [
      payer.id,
      payer,
    ]),
  );
  const lines = listOrderLines(database, { user_id: userId, week_id: weekId });
  return listOrderIntents(database, { user_id: userId, week_id: weekId }).map(
    (row) => {
      const payer = payers.get(row.payer_id);
      if (!payer) throw new Error("Intent payer is missing");
      return {
        id: row.id,
        day: row.day,
        purpose: row.purpose as (typeof payerChannels)[number],
        payer: payer.name,
        delivery: payer.delivery as (typeof deliveryLabels)[number],
        window: {
          start: formatClock(row.start_minute),
          end: formatClock(row.end_minute),
        },
        estimate_cents: row.estimate_cents,
        cap_cents:
          payer.daily_cents === null ? null : payer.daily_cents + overage,
        state: row.state as (typeof intentStates)[number],
        changed_after_approval: row.changed_after_approval === 1,
        cancelled_at: row.cancelled_at,
        lines: lines
          .filter((line) => line.intent_id === row.id)
          .map((line) => ({
            position: line.position,
            name: line.name,
            quantity: line.quantity,
            estimate_cents: line.estimate_cents,
            freshness: line.freshness as (typeof freshnessClasses)[number],
            keep_days: line.keep_days,
            freeze_on_arrival: line.freeze_on_arrival === 1,
          })),
      };
    },
  );
}

/** The week holding the day, when an agent may write to it at this revision. */
export function writableWeek(
  database: Database,
  userId: number,
  day: string,
  today: string,
  revision: number,
) {
  const week = findWeekByDay(database, userId, day);
  if (!week) throw new OperationError(404, "not_found");
  if (weekEnd(week.start_day) < today)
    throw new OperationError(409, "week_closed");
  if (week.revision !== revision)
    throw new OperationError(409, "stale_revision");
  return week;
}

export function payerNamed(payers: StoredPayer[], name: string): StoredPayer {
  const payer = payers.find(
    (candidate) => candidate.name.toLowerCase() === name.trim().toLowerCase(),
  );
  if (!payer) throw new OperationError(400, "unknown_payer");
  return payer;
}

export function payerWithId(payers: StoredPayer[], id: number): StoredPayer {
  const payer = payers.find((candidate) => candidate.id === id);
  if (!payer) throw new OperationError(400, "unknown_payer");
  return payer;
}

export const linesTotal = (lines: LineInput[]) =>
  cents(lines.reduce((total, line) => total + line.estimate_cents, 0));

export function storeLines(
  database: Database,
  userId: number,
  intentId: number,
  lines: LineInput[],
) {
  lines.forEach((line, index) =>
    insertOrderLine(database, {
      user_id: userId,
      intent_id: intentId,
      position: index + 1,
      name: line.name,
      quantity: line.quantity,
      estimate_cents: line.estimate_cents,
      freshness: line.freshness,
      keep_days: line.keep_days ?? null,
      freeze_on_arrival: line.freeze_on_arrival ? 1 : 0,
    }),
  );
}

/**
 * The payer, window and day estimate rules for one intent. A capped payer's intents that
 * are not cancelled or failed stay within its daily amount, not counting the intent itself.
 */
export function assertPlacement(
  database: Database,
  person: Pick<Person, "id" | "timezone" | "day_start_hour">,
  now: Date,
  placement: {
    day: string;
    purpose: (typeof payerChannels)[number];
    payer: StoredPayer;
    startMinute: number;
    endMinute: number;
    estimateCents: number;
    exceptId: number;
  },
) {
  const { day, payer } = placement;
  const rejection = payerRejection(
    payer,
    placement.purpose,
    weekdayOf(day),
    placement.startMinute,
    placement.endMinute,
  );
  if (rejection) throw rejection;
  assertWindowOpen(
    person,
    day,
    placement.startMinute,
    placement.endMinute,
    now,
  );
  if (payer.daily_cents === null) return;
  const used = sumDayEstimates(database, {
    user_id: person.id,
    payer_id: payer.id,
    day,
    except_id: placement.exceptId,
  });
  if (!used) throw new Error("Day estimate sum returned no row");
  if (used.total + placement.estimateCents > payer.daily_cents)
    throw new OperationError(409, "day_budget_exceeded");
}

interface DayLunchState {
  use: string;
  lunch: DayLunch | null;
}

const sameLunch = (before: DayLunch | null, after: DayLunch | null) =>
  before === after ||
  (before !== null &&
    after !== null &&
    before.payer_id === after.payer_id &&
    before.start_minute === after.start_minute &&
    before.end_minute === after.end_minute &&
    before.estimate_cents === after.estimate_cents);

/**
 * Applies the lifecycle's day change rows when a day's budget use or lunch details change.
 * An unchanged day never touches an intent. Callers hold the write transaction.
 */
export function reconcileLunchIntent(
  database: Database,
  person: Pick<Person, "id" | "timezone" | "day_start_hour">,
  now: Date,
  day: string,
  before: DayLunchState,
  after: DayLunchState,
) {
  if (before.use === after.use && sameLunch(before.lunch, after.lunch)) return;
  const [live] = selectLiveLunchIntent(database, { user_id: person.id, day });
  if (!live) return;
  const [intent] = selectOrderIntent(database, {
    user_id: person.id,
    id: live.id,
  });
  if (!intent) throw new Error("Live lunch intent is missing");
  if (after.use !== "lunch" || !after.lunch) refuseLeavingLunch(intent.state);
  assertDayChangeAllowed(intent.state);
  assertPlacement(database, person, now, {
    day,
    purpose: "lunch",
    payer: payerWithId(readPayers(database, person.id), after.lunch.payer_id),
    startMinute: after.lunch.start_minute,
    endMinute: after.lunch.end_minute,
    estimateCents: after.lunch.estimate_cents,
    exceptId: intent.id,
  });
  updateOrderIntent(
    database,
    {
      payer_id: after.lunch.payer_id,
      start_minute: after.lunch.start_minute,
      end_minute: after.lunch.end_minute,
      estimate_cents: after.lunch.estimate_cents,
    },
    { user_id: person.id, id: intent.id },
  );
  if (intent.state !== "unapproved")
    returnToApproved(database, intent, "day_change", now.toISOString());
}
