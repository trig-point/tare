import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { listDayIntents } from "../queries/plan-orders/list-day-intents.ts";
import { listOrderLines } from "../queries/plan-orders/list-order-lines.ts";
import { selectLastFailure } from "../queries/plan-orders/select-last-failure.ts";
import { formatClock } from "./clock.ts";
import { cartAllowance, remainingOnDay } from "./order-budget.ts";
import { latestCart } from "./order-carts.ts";
import { cartView } from "./order-claims.ts";
import { windowInstants } from "./order-window.ts";
import { type payerChannels, payerRejection, readPayers } from "./payers.ts";
import { personToday, storedPlanSettings, weekdayOf } from "./weeks.ts";

/** The window's end instant while it is open now; null when closed or when it maps to no instants. */
function openWindowEnd(
  person: Person,
  intent: { day: string; start_minute: number; end_minute: number },
  now: Date,
): Date | null {
  try {
    const { start, end } = windowInstants(
      person,
      intent.day,
      intent.start_minute,
      intent.end_minute,
    );
    const open =
      start.getTime() <= now.getTime() && now.getTime() < end.getTime();
    return open ? end : null;
  } catch {
    return null;
  }
}

/**
 * Today's intents the driver can act on: approved or claimable, window open now, and the payer
 * still allowing the channel, weekday and window. A stored window that no longer maps is skipped.
 */
export function listDueOrders(database: Database, person: Person, now: Date) {
  const userId = person.id;
  const today = personToday(person, now);
  const settings = storedPlanSettings(database, userId);
  const payers = new Map(
    readPayers(database, userId).map((payer) => [payer.id, payer]),
  );
  const linesByWeek = new Map<number, ReturnType<typeof listOrderLines>>();
  const due = [];
  for (const intent of listDayIntents(database, {
    user_id: userId,
    day: today,
  })) {
    const payer = payers.get(intent.payer_id);
    const windowEnd = openWindowEnd(person, intent, now);
    if (
      !payer ||
      !windowEnd ||
      payerRejection(
        payer,
        intent.purpose as (typeof payerChannels)[number],
        weekdayOf(intent.day),
        intent.start_minute,
        intent.end_minute,
      )
    )
      continue;
    if (!linesByWeek.has(intent.week_id))
      linesByWeek.set(
        intent.week_id,
        listOrderLines(database, { user_id: userId, week_id: intent.week_id }),
      );
    const current = latestCart(database, userId, intent.id);
    const cart = current?.cleared_at === null ? current : null;
    due.push({
      intent_id: intent.id,
      status: intent.state === "claimable" ? "claimable" : "needs_cart",
      day: intent.day,
      purpose: intent.purpose,
      window: {
        start: formatClock(intent.start_minute),
        end: formatClock(intent.end_minute),
      },
      window_end: windowEnd.toISOString(),
      estimate_cents: intent.estimate_cents,
      lines: (linesByWeek.get(intent.week_id) ?? [])
        .filter((line) => line.intent_id === intent.id)
        .map(({ position, name, quantity, estimate_cents }) => ({
          position,
          name,
          quantity,
          estimate_cents,
        })),
      payer: payer.name,
      delivery: payer.delivery,
      remaining_cents: remainingOnDay(
        database,
        userId,
        payer,
        intent.day,
        intent.id,
      ),
      allowance_cents: cartAllowance(
        settings.overage_cap_cents,
        cart?.approved_out_of_pocket_cents ?? null,
      ),
      tip_percent: settings.tip_percent,
      cart: cart ? cartView(database, userId, cart.id) : null,
      last_failure:
        selectLastFailure(database, { user_id: userId, intent_id: intent.id })
          ?.failure_reason ?? null,
    });
  }
  return due;
}
