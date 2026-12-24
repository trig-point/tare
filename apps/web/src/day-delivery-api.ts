import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, api, liveRefresh } from "./api.ts";
import { refreshAnswered } from "./questions-api.ts";
import { type OpenWeekView, weekViewsKey } from "./week-api.ts";

export type Delivery = "home" | "work";
type Purpose = "lunch" | "groceries";

const payer = z.object({
  name: z.string(),
  weekdays: z.array(z.string()),
  windows: z.array(z.object({ start: z.string(), end: z.string() })),
  delivery: z.enum(["work", "home"]),
  channels: z.array(z.string()),
});
export type Payer = z.infer<typeof payer>;

export const payersKey = (person: number) =>
  ["plan", person, "payers"] as const;
export async function readPayers(signal: AbortSignal) {
  return z
    .object({ payers: z.array(payer) })
    .parse(await api("/api/plan/settings", { signal })).payers;
}
export const payersQuery = (person: number) => ({
  queryKey: payersKey(person),
  queryFn: ({ signal }: { signal: AbortSignal }) => readPayers(signal),
  ...liveRefresh,
});

interface MovingOrder {
  purpose: Purpose;
  window: { start: string; end: string };
  /** False for a planned lunch that has no order yet. */
  ordered: boolean;
}
export interface DayMove {
  delivery: Delivery;
  orders: (MovingOrder & { fitting: string[] })[];
  /** Names that fit every order with more than one fitting payer; empty when none has. */
  choices: string[];
}

const settled = ["placed", "failed", "cancelled"];

/** What a day can move, preferring home, or null. The engine still decides whether it may. */
export function dayMove(
  view: OpenWeekView,
  entry: OpenWeekView["week"]["days"][number],
  payers: Payer[],
): DayMove | null {
  const { state, closed } = view.week;
  if (state !== "approved" || closed || entry.day < view.today) return null;
  const intents = view.order_intents.filter(({ day }) => day === entry.day);
  if (intents.some(({ state }) => ["placing", "uncertain"].includes(state)))
    return null;
  const live = intents.filter(({ state }) => !settled.includes(state));
  const weekday = new Date(`${entry.day}T12:00:00Z`)
    .toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })
    .toLowerCase();
  const { lunch } = entry;
  const plannedLunch =
    lunch &&
    live.length === 0 &&
    ["lunch", "toss_up"].includes(entry.budget_use) &&
    !intents.some(
      ({ purpose, state }) => purpose === "lunch" && state === "placed",
    )
      ? lunch
      : null;
  for (const delivery of ["home", "work"] as const) {
    if (delivery === "work" && !payers.some((one) => one.delivery === "work"))
      continue;
    const moving: MovingOrder[] = live
      .filter((intent) => intent.delivery !== delivery)
      .map(({ purpose, window }) => ({
        purpose: purpose as Purpose,
        window,
        ordered: true,
      }));
    const lunchPayer = payers.find(({ name }) => name === plannedLunch?.payer);
    if (plannedLunch && lunchPayer && lunchPayer.delivery !== delivery)
      moving.push({
        purpose: "lunch",
        window: plannedLunch.window,
        ordered: false,
      });
    if (moving.length === 0) continue;
    const orders = moving.map((order) => ({
      ...order,
      fitting: payers
        .filter(
          (one) =>
            one.delivery === delivery &&
            one.channels.includes(order.purpose) &&
            one.weekdays.includes(weekday) &&
            one.windows.some(
              ({ start, end }) =>
                start <= order.window.start && order.window.end <= end,
            ),
        )
        .map(({ name }) => name),
    }));
    // The engine takes one name for the whole day.
    const [first, ...rest] = orders
      .map(({ fitting }) => fitting)
      .filter((fitting) => fitting.length > 1);
    const choices = (first ?? []).filter((name) =>
      rest.every((fitting) => fitting.includes(name)),
    );
    return { delivery, orders, choices };
  }
  return null;
}

const moved = z.object({ purpose: z.string(), payer: z.string() });
const moveResult = z.object({
  moved: z.array(moved),
  stayed: z.array(moved.extend({ state: z.string() })),
  lunch_payer: z.string().nullable(),
  nothing_ordered: z.boolean(),
});
export type MoveResult = z.infer<typeof moveResult>;

/** Rereads the week and open questions afterward, refused or not, so a stale week reloads. */
export async function moveDay(
  client: QueryClient,
  person: number,
  input: { day: string; revision: number; delivery: Delivery; payer?: string },
) {
  try {
    return moveResult.parse(
      await api("/api/plan/orders/day-delivery", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    );
  } finally {
    await Promise.all([
      client.invalidateQueries({ queryKey: weekViewsKey(person) }),
      refreshAnswered(client, person),
    ]);
  }
}

const refusalText: Record<string, string> = {
  order_in_progress: "An order is being placed",
  ask_agent_to_add_payer: "Ask your agent to add a payer",
  payer_choice_required: "Pick a payer",
  payer_not_allowed: "That payer can’t take these orders",
  nothing_to_move: "Nothing to move",
  week_not_approved: "The week isn’t approved",
  order_window_closed: "The order time has passed",
  stale_revision: "Changed elsewhere, try again",
  day_budget_exceeded: "Over the payer’s daily amount",
  window_crosses_day: "The order time crosses two days",
  week_closed: "The week is over",
};

export function moveFailureText(error: unknown) {
  return (
    (error instanceof ApiError && error.code && refusalText[error.code]) ||
    "Couldn’t move the orders"
  );
}
