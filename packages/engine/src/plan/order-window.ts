import type { Person } from "../auth/middleware.ts";
import { supportedZone, wallInstant } from "../calendar/time.ts";
import { shiftDay } from "../logging/day.ts";
import { OperationError } from "../operations/registry.ts";

/**
 * The instants a local clock window covers on a plan day. Clock minutes before the day-start
 * hour fall on the next calendar date, and a window across that boundary is rejected.
 */
export function windowInstants(
  person: Pick<Person, "timezone" | "day_start_hour">,
  day: string,
  startMinute: number,
  endMinute: number,
) {
  const boundary = person.day_start_hour * 60;
  if (startMinute < boundary && endMinute > boundary)
    throw new OperationError(409, "window_crosses_day");
  const date = startMinute < boundary ? shiftDay(day, 1) : day;
  const midnight = Date.parse(`${date}T00:00:00.000Z`);
  const zone = supportedZone(person.timezone);
  const at = (minute: number) =>
    wallInstant(new Date(midnight + minute * 60_000), zone, "boundary");
  return { start: at(startMinute), end: at(endMinute) };
}

/** A window that has ended is closed on any day; a later day's window is still ahead. */
export function assertWindowOpen(
  person: Pick<Person, "timezone" | "day_start_hour">,
  day: string,
  startMinute: number,
  endMinute: number,
  now: Date,
) {
  const { end } = windowInstants(person, day, startMinute, endMinute);
  if (now.getTime() >= end.getTime())
    throw new OperationError(409, "order_window_closed");
}

/** The window's end instant while it is open (start inclusive, end exclusive); null when closed or when it maps to no instants. */
export function openWindowEnd(
  person: Pick<Person, "timezone" | "day_start_hour">,
  day: string,
  startMinute: number,
  endMinute: number,
  now: Date,
): Date | null {
  try {
    const { start, end } = windowInstants(person, day, startMinute, endMinute);
    return start.getTime() <= now.getTime() && now.getTime() < end.getTime()
      ? end
      : null;
  } catch {
    return null;
  }
}

/** True while the window is open; a stored window that no longer maps to instants is not open. */
export function windowOpenNow(
  person: Pick<Person, "timezone" | "day_start_hour">,
  day: string,
  startMinute: number,
  endMinute: number,
  now: Date,
): boolean {
  return openWindowEnd(person, day, startMinute, endMinute, now) !== null;
}
