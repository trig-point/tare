import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { OperationError } from "../operations/registry.ts";
import { archivePlanPayer } from "../queries/plan-payers/archive-plan-payer.ts";
import { countPayerDays } from "../queries/plan-payers/count-payer-days.ts";
import { countPayerIntents } from "../queries/plan-payers/count-payer-intents.ts";
import { deletePlanPayer } from "../queries/plan-payers/delete-plan-payer.ts";
import { deletePlanPayerWindows } from "../queries/plan-payers/delete-plan-payer-windows.ts";
import { insertPlanPayer } from "../queries/plan-payers/insert-plan-payer.ts";
import { insertPlanPayerWindow } from "../queries/plan-payers/insert-plan-payer-window.ts";
import { listPayerLunchDays } from "../queries/plan-payers/list-payer-lunch-days.ts";
import { listPlanPayerWindows } from "../queries/plan-payers/list-plan-payer-windows.ts";
import { listPlanPayers } from "../queries/plan-payers/list-plan-payers.ts";
import {
  type ListUpcomingIntentsResult,
  listUpcomingIntents,
} from "../queries/plan-payers/list-upcoming-intents.ts";
import { updatePlanPayer } from "../queries/plan-payers/update-plan-payer.ts";
import { cents, formatClock, parseWindow } from "./clock.ts";
import { isLiveState } from "./order-lifecycle.ts";
import { weekdayNames, weekdayOf } from "./weeks.ts";

export const deliveryLabels = ["work", "home"] as const;
export const payerChannels = ["groceries", "lunch"] as const;

const clockWindow = zod.strictObject({
  start: zod.string(),
  end: zod.string(),
});
export const payerInput = zod.strictObject({
  name: zod.string(),
  daily_cents: zod.number().nullable(),
  weekdays: zod.array(zod.string()).max(14),
  windows: zod.array(clockWindow).max(4),
  delivery: zod.enum(deliveryLabels),
  channels: zod.array(zod.enum(payerChannels)).min(1).max(2),
});
export const payerSchema = zod.strictObject({
  name: zod.string(),
  daily_cents: zod.number().int().nullable(),
  weekdays: zod.array(zod.string()),
  windows: zod.array(clockWindow),
  delivery: zod.enum(deliveryLabels),
  channels: zod.array(zod.enum(payerChannels)),
});

export interface StoredPayer {
  id: number;
  name: string;
  daily_cents: number | null;
  weekday_mask: number;
  delivery: (typeof deliveryLabels)[number];
  groceries: boolean;
  lunch: boolean;
  windows: { start_minute: number; end_minute: number }[];
}
type PayerInput = zod.output<typeof payerInput>;
export interface DayLunch {
  payer_id: number;
  start_minute: number;
  end_minute: number;
  estimate_cents: number;
}

export function readPayers(database: Database, userId: number): StoredPayer[] {
  const windows = listPlanPayerWindows(database, { user_id: userId });
  return listPlanPayers(database, { user_id: userId }).map((row) => ({
    id: row.id,
    name: row.name,
    daily_cents: row.daily_cents,
    weekday_mask: row.weekday_mask,
    delivery: row.delivery as StoredPayer["delivery"],
    groceries: row.groceries === 1,
    lunch: row.lunch === 1,
    windows: windows
      .filter((window) => window.payer_id === row.id)
      .map(({ start_minute, end_minute }) => ({ start_minute, end_minute })),
  }));
}

export function payerView(payer: StoredPayer): zod.output<typeof payerSchema> {
  return {
    name: payer.name,
    daily_cents: payer.daily_cents,
    weekdays: weekdayNames.filter((_name, index) =>
      Boolean(payer.weekday_mask & (1 << index)),
    ),
    windows: payer.windows.map((window) => ({
      start: formatClock(window.start_minute),
      end: formatClock(window.end_minute),
    })),
    delivery: payer.delivery,
    channels: payerChannels.filter((channel) => payer[channel]),
  };
}

/** Why a payer cannot buy this channel in this window, or null when it can. */
export function payerRejection(
  payer: StoredPayer,
  channel: (typeof payerChannels)[number],
  weekday: number,
  startMinute: number,
  endMinute: number,
): OperationError | null {
  if (!payer[channel])
    return new OperationError(
      409,
      channel === "lunch"
        ? "payer_cannot_buy_lunch"
        : "payer_cannot_buy_groceries",
    );
  if (!(payer.weekday_mask & (1 << weekday)))
    return new OperationError(409, "payer_weekday_not_allowed");
  if (
    !payer.windows.some(
      (window) =>
        window.start_minute <= startMinute && endMinute <= window.end_minute,
    )
  )
    return new OperationError(409, "window_outside_payer");
  return null;
}

function parsePayer(input: PayerInput): Omit<StoredPayer, "id"> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 40)
    throw new OperationError(400, "invalid_payer");
  let mask = 0;
  for (const weekday of input.weekdays) {
    const index = weekdayNames.indexOf(
      weekday as (typeof weekdayNames)[number],
    );
    if (index < 0) throw new OperationError(400, "unknown_weekday");
    mask |= 1 << index;
  }
  if (mask === 0) throw new OperationError(400, "weekdays_required");
  const windows = input.windows
    .map(parseWindow)
    .sort((first, second) => first.start_minute - second.start_minute);
  if (windows.length === 0) throw new OperationError(400, "invalid_window");
  windows.forEach((window, index) => {
    const before = windows[index - 1];
    if (before && window.start_minute < before.end_minute)
      throw new OperationError(400, "invalid_window");
  });
  return {
    name,
    daily_cents: input.daily_cents === null ? null : cents(input.daily_cents),
    weekday_mask: mask,
    delivery: input.delivery,
    groceries: input.channels.includes("groceries"),
    lunch: input.channels.includes("lunch"),
    windows,
  };
}

const intentFits = (payer: StoredPayer, intent: ListUpcomingIntentsResult) =>
  !payerRejection(
    payer,
    intent.purpose as (typeof payerChannels)[number],
    weekdayOf(intent.day),
    intent.start_minute,
    intent.end_minute,
  );

/**
 * Refuses a save that narrows a payer below a live intent that fit it (payer_in_use) or lowers
 * its daily amount below a day's estimates (day_budget_exceeded).
 */
function assertIntentsFit(
  stored: StoredPayer[],
  parsed: Omit<StoredPayer, "id">[],
  intents: ListUpcomingIntentsResult[],
) {
  for (const old of stored) {
    const next = parsed.find(
      (payer) => payer.name.toLowerCase() === old.name.toLowerCase(),
    );
    const own = intents.filter((intent) => intent.payer_id === old.id);
    const live = own.filter((intent) => isLiveState(intent.state));
    if (
      live.length > 0 &&
      (!next ||
        live.some(
          (intent) =>
            intentFits(old, intent) &&
            !intentFits({ ...next, id: old.id }, intent),
        ))
    )
      throw new OperationError(409, "payer_in_use");
    const cap = next?.daily_cents ?? null;
    if (cap === null || (old.daily_cents !== null && cap >= old.daily_cents))
      continue;
    const totals = new Map<string, number>();
    for (const intent of own)
      totals.set(
        intent.day,
        (totals.get(intent.day) ?? 0) + intent.estimate_cents,
      );
    if ([...totals.values()].some((total) => total > cap))
      throw new OperationError(409, "day_budget_exceeded");
  }
}

/**
 * Makes the stored payers match the list, matching by name. A payer a day from today on
 * uses, by a lunch day or a live intent, cannot be removed or changed so it no longer fits,
 * and a lowered daily amount cannot sit below a day's estimates. A removed payer only past
 * days or finished intents used is archived, and an unused one is deleted.
 */
export function replacePayers(
  database: Database,
  userId: number,
  inputs: PayerInput[],
  today: string,
  archivedAt: string,
) {
  const parsed = inputs.map(parsePayer);
  const names = new Set(parsed.map((payer) => payer.name.toLowerCase()));
  if (names.size !== parsed.length)
    throw new OperationError(400, "duplicate_payer");
  const stored = readPayers(database, userId);
  const upcoming = listPayerLunchDays(database, {
    user_id: userId,
    first_day: today,
  });
  assertIntentsFit(
    stored,
    parsed,
    listUpcomingIntents(database, { user_id: userId, first_day: today }),
  );
  const removed = stored.filter((old) => !names.has(old.name.toLowerCase()));
  if (
    removed.some((old) => upcoming.some((day) => day.lunch_payer_id === old.id))
  )
    throw new OperationError(409, "payer_in_use");
  for (const old of removed) {
    const placement = { user_id: userId, payer_id: old.id };
    // An intent in any state keeps its payer's name, so the payer is archived.
    if (
      countPayerDays(database, placement)?.count ||
      countPayerIntents(database, placement)?.count
    ) {
      archivePlanPayer(
        database,
        { archived_at: archivedAt },
        { user_id: userId, id: old.id },
      );
      deletePlanPayerWindows(database, { user_id: userId, payer_id: old.id });
    } else deletePlanPayer(database, { user_id: userId, id: old.id });
  }
  for (const payer of parsed) {
    const existing = stored.find(
      (old) => old.name.toLowerCase() === payer.name.toLowerCase(),
    );
    const columns = {
      user_id: userId,
      name: payer.name,
      daily_cents: payer.daily_cents,
      weekday_mask: payer.weekday_mask,
      delivery: payer.delivery,
      groceries: payer.groceries ? 1 : 0,
      lunch: payer.lunch ? 1 : 0,
    };
    let payerId: number;
    if (existing) {
      payerId = existing.id;
      const { user_id: _owner, ...changes } = columns;
      updatePlanPayer(database, changes, { user_id: userId, id: payerId });
      deletePlanPayerWindows(database, { user_id: userId, payer_id: payerId });
    } else {
      const row = insertPlanPayer(database, columns);
      if (!row) throw new Error("Payer insert returned no row");
      payerId = row.id;
    }
    for (const window of payer.windows)
      insertPlanPayerWindow(database, {
        user_id: userId,
        payer_id: payerId,
        ...window,
      });
    for (const day of upcoming.filter((row) => row.lunch_payer_id === payerId))
      if (
        payerRejection(
          { ...payer, id: payerId },
          "lunch",
          weekdayOf(day.day),
          day.lunch_start_minute as number,
          day.lunch_end_minute as number,
        )
      )
        throw new OperationError(409, "payer_in_use");
  }
}

interface DayLunchInput {
  budget_use?: string;
  payer?: string;
  window?: { start: string; end: string };
  estimate_cents?: number;
}

/**
 * The lunch details a day keeps after an edit. A lunch or toss-up day needs a payer
 * that allows its weekday and the lunch channel, a window inside one of the payer's, and an estimate.
 */
export function resolveDayLunch(
  database: Database,
  userId: number,
  day: string,
  current: { budget_use: string; lunch: DayLunch | null },
  input: DayLunchInput,
): DayLunch | null {
  const use = input.budget_use ?? current.budget_use;
  const given =
    input.payer !== undefined ||
    input.window !== undefined ||
    input.estimate_cents !== undefined;
  if (use !== "lunch" && use !== "toss_up") {
    if (given) throw new OperationError(400, "not_a_lunch_day");
    return null;
  }
  if (!given && input.budget_use === undefined) return current.lunch;
  const payers = readPayers(database, userId);
  const named = input.payer?.trim().toLowerCase();
  const payer =
    named === undefined
      ? payers.find((candidate) => candidate.id === current.lunch?.payer_id)
      : payers.find((candidate) => candidate.name.toLowerCase() === named);
  if (named !== undefined && !payer)
    throw new OperationError(400, "unknown_payer");
  const window = input.window
    ? parseWindow(input.window)
    : current.lunch && {
        start_minute: current.lunch.start_minute,
        end_minute: current.lunch.end_minute,
      };
  const estimate =
    input.estimate_cents === undefined
      ? current.lunch?.estimate_cents
      : cents(input.estimate_cents);
  if (!payer || !window || estimate === undefined)
    throw new OperationError(400, "lunch_details_required");
  const rejection = payerRejection(
    payer,
    "lunch",
    weekdayOf(day),
    window.start_minute,
    window.end_minute,
  );
  if (rejection) throw rejection;
  return { payer_id: payer.id, ...window, estimate_cents: estimate };
}
