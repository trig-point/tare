import { setImmediate } from "node:timers/promises";
import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { readCalendarSettings } from "../calendar/settings.ts";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { shiftDay } from "../logging/day.ts";
import { OperationError } from "../operations/registry.ts";
import { checkDay } from "../plan/check.ts";
import { cancelIntent, isLiveState } from "../plan/order-lifecycle.ts";
import { selectedTemplate } from "../plan/reader.ts";
import { entryRank } from "../plan/slots.ts";
import { currentPlanSettings, readPlanLimits } from "../plan/weeks.ts";
import { selectLunchAnswer } from "../queries/plan-lunch/select-lunch-answer.ts";
import { listDayLunchIntents } from "../queries/plan-orders/list-day-lunch-intents.ts";
import { setPlanWeekDay } from "../queries/plan-weeks/set-plan-week-day.ts";
import { listMoveDays } from "../queries/prep/list-move-days.ts";
import { listSweepContainers } from "../queries/prep/list-sweep-containers.ts";
import { selectContainer } from "../queries/prep/select-container.ts";
import { selectDayTypeChoice } from "../queries/prep/select-day-type-choice.ts";
import { selectSlotLatestItem } from "../queries/prep/select-slot-latest-item.ts";
import { selectLedgerEntries } from "../queries/select-ledger-entries.ts";
import { selectTemplateSlots } from "../queries/select-template-slots.ts";
import { linkIsLive, moveContainer } from "./containers.ts";
import type { SweepResult } from "./sweep.ts";

type Row = ReturnType<typeof listSweepContainers>[number];
type Base = { person: Person; now: Date; today: string };
type Context = Base & {
  limits: { protein_floor_g: number; kcal_ceiling: number };
};

/** The refusals of moveContainer that only mean this slot is not a fit. */
const notFitCodes = new Set([
  "slot_ended",
  "slot_has_intake",
  "slot_holds_container",
  "container_spoils",
  "before_prep_day",
  "slot_not_later",
  "slot_not_found",
  "no_day_type",
  "day_in_past",
  "day_outside_open_weeks",
  "container_already_in_slot",
]);

/** Thrown inside a trial write to roll it back; the caller moves on to the next slot. */
class NotFit extends Error {}

const sameName = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * A dead link whose own slot already holds intake waits for the sweep's verdict instead of
 * moving, so a calendar refresh that flips today's template after lunch was logged cannot
 * take the credit away from the old item.
 */
function awaitsVerdict(
  database: Database,
  person: Person,
  today: string,
  row: Row,
): boolean {
  if (
    row.item_day !== today ||
    row.item_state !== "planned" ||
    row.item_template_id === null
  )
    return false;
  const slots = selectTemplateSlots(database, {
    user_id: person.id,
    template_id: row.item_template_id,
  });
  const slot = slots.find(
    (candidate) => candidate.position === row.item_position,
  );
  return (
    slot !== undefined &&
    selectLedgerEntries(database, { user_id: person.id, day: today }).some(
      (entry) => entryRank(slots, slot, entry, person) !== null,
    )
  );
}

/** Fridge containers still in date with no live link, spoiling soonest first. */
function unplaced(
  database: Database,
  { person, now, today }: Base,
  skip: ReadonlySet<number>,
) {
  return listSweepContainers(database, { user_id: person.id })
    .filter(
      (row) =>
        row.state === "fridge" &&
        !skip.has(row.id) &&
        row.spoil_by !== null &&
        row.spoil_by >= today &&
        (row.planned_item_id === null ||
          !linkIsLive(database, person, row.planned_item_id, today, now)) &&
        !awaitsVerdict(database, person, today, row),
    )
    .toSorted(
      (left, right) =>
        (left.spoil_by as string).localeCompare(right.spoil_by as string) ||
        left.id - right.id,
    );
}

/** The lunch day's order gives way to the container, unless a placed, placing or uncertain order or an answered Yes holds the lunch. */
function bumpLunch(
  database: Database,
  context: Context,
  day: { day: string; week_id: number; free: number },
) {
  const { person, now } = context;
  const intents = listDayLunchIntents(database, {
    user_id: person.id,
    day: day.day,
  });
  const answer = selectLunchAnswer(database, {
    user_id: person.id,
    subject_ref: day.day,
  });
  if (
    intents.some(({ state }) =>
      ["placed", "placing", "uncertain"].includes(state),
    ) ||
    (answer?.answer && JSON.parse(answer.answer).action === "yes")
  )
    throw new NotFit();
  const live = intents.find(({ state }) => isLiveState(state));
  if (live) cancelIntent(database, live, now.toISOString());
  setPlanWeekDay(
    database,
    {
      free: day.free,
      budget_use: "none",
      lunch_payer_id: null,
      lunch_start_minute: null,
      lunch_end_minute: null,
      lunch_estimate_cents: null,
    },
    { user_id: person.id, week_id: day.week_id, day: day.day },
  );
}

/**
 * Tries one slot in one transaction: every rule is read again before the first write, a lunch
 * day's lunch is bumped, and the day must still pass the check. Anything else rolls back.
 */
function trySlot(
  scope: WriteScope,
  context: Context,
  row: Row,
  target: { day: string; position: number },
) {
  const database = scopeDatabase(scope);
  const { person, now, today, limits } = context;
  const { day, position } = target;
  const firstOpen = shiftDay(today, -6);
  const dayRows = (first: string) =>
    listMoveDays(database, {
      user_id: person.id,
      first_day: first,
      last_day: first,
      first_open_start: firstOpen,
    });
  const [container] = selectContainer(database, {
    user_id: person.id,
    id: row.id,
  });
  const [dayRow] = dayRows(day);
  const plan = selectedTemplate(database, person, day, now);
  const slot = plan.slots.find((candidate) => candidate.position === position);
  if (
    container?.state !== "fridge" ||
    container.spoil_by === null ||
    container.spoil_by < day ||
    day < today ||
    (container.planned_item_id !== null &&
      linkIsLive(database, person, container.planned_item_id, today, now)) ||
    !dayRow ||
    !plan.template ||
    !slot ||
    !sameName(slot.name, row.batch_slot)
  )
    throw new NotFit();
  const latest = selectSlotLatestItem(database, {
    user_id: person.id,
    day,
    template_id: plan.template.id,
    position,
  });
  // A meal-kit item gives way; ordinary food, a container, an eaten item and a slot the person skipped do not.
  if (
    latest &&
    (latest.state === "eaten" ||
      (latest.state === "skipped" && latest.person_skipped === 1) ||
      (latest.state === "planned" && latest.order_meal_id === null))
  )
    throw new NotFit();
  if (dayRow.budget_use === "lunch" && sameName(slot.name, "lunch"))
    bumpLunch(database, context, dayRow);
  try {
    moveContainer(scope, person, now, { containerId: row.id, day, position });
  } catch (error) {
    if (error instanceof OperationError && notFitCodes.has(error.code))
      throw new NotFit();
    throw error;
  }
  const [fresh] = dayRows(day);
  if (
    !fresh ||
    checkDay(database, person, now, limits, fresh)?.status !== "pass"
  )
    throw new NotFit();
}

/** Tries each later slot of the container's kind, soonest first; true once one commits. */
function moveOne(database: Database, context: Context, row: Row): boolean {
  const { person, now, today } = context;
  const days = listMoveDays(database, {
    user_id: person.id,
    first_day: today,
    last_day: row.spoil_by as string,
    first_open_start: shiftDay(today, -6),
  });
  for (const { day } of days) {
    const slots = selectedTemplate(database, person, day, now)
      .slots.filter((slot) => sameName(slot.name, row.batch_slot))
      .toSorted((left, right) => left.start_minute - right.start_minute);
    for (const { position } of slots) {
      try {
        writeTransaction(database, (scope) =>
          trySlot(scope, context, row, { day, position }),
        );
        return true;
      } catch (error) {
        if (!(error instanceof NotFit)) throw error;
      }
    }
  }
  return false;
}

/** True when today's day type may still change under a calendar refresh that has not landed. */
function calendarPending(database: Database, { person, now, today }: Base) {
  return (
    selectDayTypeChoice(database, { user_id: person.id, day: today }) ===
      null &&
    ["pending", "unavailable"].includes(
      readCalendarSettings(database, person, now).status,
    )
  );
}

/**
 * Moves each unplaced fridge container to the earliest later slot that fits. After a move the
 * search restarts from the earliest-spoiling container, because a move can make an earlier
 * failure fit; it ends when a full pass moves nothing. `unfit` keeps only that last pass.
 */
export async function moveUnplaced(
  database: Database,
  person: Person,
  now: Date,
  today: string,
  config: Parameters<typeof readPlanLimits>[3],
  signal: AbortSignal,
  result: SweepResult,
): Promise<void> {
  const base = { person, now, today };
  const waiting = unplaced(database, base, new Set());
  if (waiting.length === 0) return;
  if (calendarPending(database, base)) {
    result.deferred.push(...waiting.map(({ id }) => id));
    return;
  }
  const limits = readPlanLimits(
    database,
    person,
    now,
    config,
    currentPlanSettings(database, person.id, today),
  );
  if (limits.protein_floor_g === null || limits.kcal_ceiling === null) {
    result.notJudged.push(...waiting.map(({ id }) => id));
    return;
  }
  const context = {
    ...base,
    limits: {
      protein_floor_g: limits.protein_floor_g,
      kcal_ceiling: limits.kcal_ceiling,
    },
  };
  const settled = new Set<number>();
  for (let moved = true; moved; ) {
    moved = false;
    result.unfit.length = 0;
    for (const row of unplaced(database, context, settled)) {
      signal.throwIfAborted();
      await setImmediate(undefined, { signal });
      try {
        if (moveOne(database, context, row)) {
          result.moved.push(row.id);
          settled.add(row.id);
          moved = true;
          break;
        }
        result.unfit.push(row.id);
      } catch (error) {
        settled.add(row.id);
        result.notJudged.push(row.id);
        result.failed.push(row.id);
        console.error(
          "container_move_failed",
          person.id,
          error instanceof Error ? error.name : "UnknownError",
        );
      }
    }
  }
}
