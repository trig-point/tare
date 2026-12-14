import type { CheckReason, DayCheck } from "@tare/nutrition";
import { shiftDay } from "../logging/day.ts";

export const dayReasons = ["lunch_order_missing"] as const;
export type DayReason = CheckReason | (typeof dayReasons)[number];
export type DayResult = Omit<DayCheck, "reasons"> & {
  readonly reasons: readonly DayReason[];
};

export interface OrderCheckDay {
  readonly day: string;
  readonly free: boolean;
  readonly budget_use: "none" | "groceries" | "lunch" | "toss_up";
}

export interface OrderCheckLine {
  readonly position: number;
  readonly name: string;
  readonly freshness: "staple" | "frozen" | "fresh";
  readonly keep_days: number | null;
  readonly freeze_on_arrival: boolean;
}

export interface OrderCheckIntent {
  readonly id: number;
  readonly day: string;
  readonly purpose: "groceries" | "lunch";
  readonly state: string;
  /** Epoch milliseconds, for a cancelled intent only. */
  readonly cancelled_at_ms: number | null;
  /** Epoch milliseconds the intent's window opened; needed only for a lunch intent cancelled today. */
  readonly window_start_ms: number | null;
  readonly lines: readonly OrderCheckLine[];
}

export interface TooEarlyLine {
  readonly reason: "order_too_early";
  readonly intent_id: number;
  readonly day: string;
  readonly position: number;
  readonly name: string;
  readonly prep_day: string;
}

/** A lunch intent that is not cancelled counts; on today, so does one cancelled once its window had opened. */
function satisfiesLunch(intent: OrderCheckIntent, today: string): boolean {
  if (intent.state !== "cancelled") return true;
  return (
    intent.day === today &&
    intent.cancelled_at_ms !== null &&
    intent.window_start_ms !== null &&
    intent.cancelled_at_ms >= intent.window_start_ms
  );
}

/**
 * The order checks over the days and intents the caller gathered: the days from today
 * that are not free and lack a lunch order, and each fresh line ordered too early for
 * the prep day it feeds. Never reads or changes anything.
 */
export function checkOrders(input: {
  today: string;
  days: readonly OrderCheckDay[];
  intents: readonly OrderCheckIntent[];
  prepDayFor: (orderDay: string) => string;
}): { lunch_missing: string[]; orders: TooEarlyLine[] } {
  const { today, intents } = input;
  const lunch_missing = input.days
    .filter(
      (day) =>
        day.day >= today &&
        !day.free &&
        day.budget_use === "lunch" &&
        !intents.some(
          (intent) =>
            intent.purpose === "lunch" &&
            intent.day === day.day &&
            satisfiesLunch(intent, today),
        ),
    )
    .map((day) => day.day);
  const orders: TooEarlyLine[] = [];
  for (const intent of intents) {
    if (
      intent.purpose !== "groceries" ||
      intent.state === "cancelled" ||
      intent.day < today
    )
      continue;
    const risky = intent.lines.filter(
      (line) =>
        line.freshness === "fresh" &&
        !line.freeze_on_arrival &&
        line.keep_days !== null,
    );
    if (risky.length === 0) continue;
    const prepDay = input.prepDayFor(intent.day);
    for (const line of risky)
      if (shiftDay(intent.day, line.keep_days as number) < prepDay)
        orders.push({
          reason: "order_too_early",
          intent_id: intent.id,
          day: intent.day,
          position: line.position,
          name: line.name,
          prep_day: prepDay,
        });
  }
  return { lunch_missing, orders };
}

/** Adds `lunch_order_missing` to the judged days listed and recomputes each one's status. */
export function withLunchReasons(
  days: readonly DayCheck[],
  missing: readonly string[],
): DayResult[] {
  return days.map((result) => {
    if (
      (result.status !== "pass" && result.status !== "fail") ||
      !missing.includes(result.day)
    )
      return result;
    return {
      ...result,
      status: "fail",
      reasons: [...result.reasons, "lunch_order_missing"],
    };
  });
}
