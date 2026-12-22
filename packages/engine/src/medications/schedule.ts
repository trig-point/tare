import { z } from "zod";
import { calendarDayMs, wallInstant, wallTime } from "../calendar/time.ts";
import { shiftDay } from "../logging/day.ts";
import type { ListRevisionsResult } from "../queries/medications/list-revisions.ts";

export const weekdays = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;
export const scheduleDays = z.array(z.enum(weekdays)).min(1).max(7);
export const scheduleTimes = z
  .array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/))
  .min(1)
  .max(1440);
const noDays = z.array(z.enum(weekdays)).length(0);
export const horizonMs = 14 * calendarDayMs;

export function readSchedule(revision: ListRevisionsResult) {
  const days = JSON.parse(revision.days);
  return {
    days:
      revision.interval_days === null
        ? scheduleDays.parse(days)
        : noDays.parse(days),
    times: scheduleTimes.parse(JSON.parse(revision.times)),
    interval_days: revision.interval_days,
  };
}

export const slotKey = (slot: { slot_date: string; slot_time: string }) =>
  `${slot.slot_date}T${slot.slot_time}`;

export function slotInstant(
  slot: { slot_date: string; slot_time: string },
  zone: string,
) {
  return wallInstant(new Date(`${slotKey(slot)}:00.000Z`), zone).toISOString();
}

export function hasSlot(
  revision: ListRevisionsResult,
  slot: { slot_date: string; slot_time: string },
) {
  const { days, times } = readSchedule(revision);
  return (
    days.includes(weekday(slot.slot_date)) && times.includes(slot.slot_time)
  );
}

function weekday(day: string) {
  const name = weekdays[new Date(`${day}T00:00:00.000Z`).getUTCDay()];
  if (!name) throw new Error("Invalid medication slot date");
  return name;
}

export function expand(
  revision: ListRevisionsResult,
  from: string,
  until: string,
) {
  const start = from > revision.effective_from ? from : revision.effective_from;
  const end =
    revision.effective_to && revision.effective_to < until
      ? revision.effective_to
      : until;
  if (end <= start) return [];
  const { days, times } = readSchedule(revision);
  // An interval has no weekdays: its one open dose is planned from the last dose.
  if (!days.length) return [];
  const first = shiftDay(
    wallTime(new Date(start), revision.timezone).toISOString().slice(0, 10),
    -1,
  );
  const last = wallTime(new Date(end), revision.timezone)
    .toISOString()
    .slice(0, 10);
  const slots = [];
  for (let day = first; day <= last; day = shiftDay(day, 1)) {
    if (!days.includes(weekday(day))) continue;
    for (const time of times) {
      const key = { slot_date: day, slot_time: time };
      const slot_at = slotInstant(key, revision.timezone);
      if (start <= slot_at && slot_at < end) slots.push({ ...key, slot_at });
    }
  }
  return slots;
}

export function nextSlot(
  revisions: ListRevisionsResult[],
  after: string,
  exclude?: Parameters<typeof slotKey>[0],
) {
  const start = exclude ? after : new Date(Date.parse(after) + 1).toISOString();
  const until = new Date(Date.parse(start) + horizonMs).toISOString();
  return revisions
    .flatMap((revision) => expand(revision, start, until))
    .filter(
      (slot) =>
        !exclude ||
        (slotKey(slot) !== slotKey(exclude) &&
          (slot.slot_at > after || slotKey(slot) > slotKey(exclude))),
    )
    .sort(
      (left, right) =>
        left.slot_at.localeCompare(right.slot_at) ||
        slotKey(left).localeCompare(slotKey(right)),
    )[0];
}

/** The wall time on a Tare day: a time before the day start is on the next date. */
export function slotOnDay(day: string, time: string, dayStartHour: number) {
  const early = Number(time.slice(0, 2)) < dayStartHour;
  return { slot_date: early ? shiftDay(day, 1) : day, slot_time: time };
}

export function nextOccurrence(time: string, from: string, zone: string) {
  let day = shiftDay(
    wallTime(new Date(from), zone).toISOString().slice(0, 10),
    -1,
  );
  while (slotInstant({ slot_date: day, slot_time: time }, zone) < from)
    day = shiftDay(day, 1);
  return { slot_date: day, slot_time: time };
}

export function nextMinute(slot: Parameters<typeof slotKey>[0]) {
  const next = new Date(Date.parse(`${slotKey(slot)}:00.000Z`) + 60_000);
  const [slot_date = "", time = ""] = next.toISOString().split("T");
  return { slot_date, slot_time: time.slice(0, 5) };
}
