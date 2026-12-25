import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  calendarDayMs,
  supportedZone,
  wallInstant,
} from "../../../packages/engine/src/calendar/time.ts";
import { ApiError, api, liveRefresh } from "./api.ts";
import { refreshAnswered } from "./questions-api.ts";
import { type OpenWeekView, weekViewsKey } from "./week-api.ts";

export type Delivery = "home" | "work";
type Purpose = "lunch" | "groceries";

// Settings sends the whole list back on a save, so every stored field has to be read.
const payer = z.object({
  name: z.string(),
  daily_cents: z.number().int().nullable(),
  weekdays: z.array(z.string()),
  windows: z.array(z.object({ start: z.string(), end: z.string() })),
  delivery: z.enum(["work", "home"]),
  channels: z.array(z.string()),
});
export type SavedPayer = z.infer<typeof payer>;
export type Payer = Omit<SavedPayer, "daily_cents">;
const payerList = z.object({ payers: z.array(payer) });

export const payersKey = (person: number) =>
  ["plan", person, "payers"] as const;
export async function readPayers(signal: AbortSignal) {
  return payerList.parse(await api("/api/plan/settings", { signal })).payers;
}

const payerCards = z.object({
  cards: z.array(
    z.object({ card_id: z.string(), brand: z.string(), last_four: z.string() }),
  ),
  choices: z.array(
    z.object({ payer: z.string(), card_id: z.string(), missing: z.boolean() }),
  ),
});
export type PayerCards = z.infer<typeof payerCards>;
export const payerCardsKey = (person: number) =>
  ["plan", person, "payer-cards"] as const;
export const payerCardsQuery = (person: number) => ({
  queryKey: payerCardsKey(person),
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    payerCards.parse(await api("/api/plan/payer-cards", { signal })),
  ...liveRefresh,
});

export type PayerChange =
  | { kind: "add"; payer: SavedPayer }
  | {
      kind: "change";
      before: SavedPayer;
      payer: SavedPayer;
      /** Set only when the person picked another card; null is the default card. */
      card?: string | null;
    }
  | { kind: "remove"; before: SavedPayer };

export class ChangedElsewhere extends Error {
  payers: SavedPayer[];
  constructor(payers: SavedPayer[]) {
    super("Payer changed elsewhere");
    this.payers = payers;
  }
}

/** The endpoint replaces the whole list, so one change is applied to a fresh read of it. */
export async function savePayer(change: PayerChange) {
  const latest = await readPayers(new AbortController().signal);
  let payers: SavedPayer[];
  if (change.kind === "add") payers = [...latest, change.payer];
  else {
    const current = latest.find(({ name }) => name === change.before.name);
    if (!current || JSON.stringify(current) !== JSON.stringify(change.before))
      throw new ChangedElsewhere(latest);
    // The card goes first: a refusal then leaves the payer as the form opened it.
    if (change.kind === "change" && change.card !== undefined)
      await api("/api/plan/payer-cards", {
        method: "POST",
        body: JSON.stringify({ payer: current.name, card_id: change.card }),
      });
    payers =
      change.kind === "remove"
        ? latest.filter((one) => one !== current)
        : latest.map((one) => (one === current ? change.payer : one));
  }
  return payerList.parse(
    await api("/api/plan/settings", {
      method: "POST",
      body: JSON.stringify({ payers }),
    }),
  ).payers;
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

export interface Clock {
  now: Date;
  timezone: string;
  day_start_hour: number;
}

/** The engine's window rule: it must not cross the day start, and it closes at its end instant. */
function windowOpen(
  day: string,
  { start, end }: MovingOrder["window"],
  clock: Clock,
) {
  const minutes = (text: string) =>
    Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
  const boundary = clock.day_start_hour * 60;
  if (minutes(start) < boundary && minutes(end) > boundary) return false;
  const midnight =
    Date.parse(`${day}T00:00:00.000Z`) +
    (minutes(start) < boundary ? calendarDayMs : 0);
  return (
    clock.now <
    wallInstant(
      new Date(midnight + minutes(end) * 60_000),
      supportedZone(clock.timezone),
      "boundary",
    )
  );
}

/** What a day can move, preferring home, or null. The engine still decides whether it may. */
export function dayMove(
  view: OpenWeekView,
  entry: OpenWeekView["week"]["days"][number],
  payers: Payer[],
  clock: Clock,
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
  // The day's stored lunch payer moves too, even with no lunch order.
  const plannedLunch =
    lunch &&
    ["lunch", "toss_up"].includes(entry.budget_use) &&
    !intents.some(
      ({ purpose, state }) => purpose === "lunch" && state === "placed",
    ) &&
    windowOpen(entry.day, lunch.window, clock)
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
    // A lunch order that moves carries the stored payer with it.
    if (
      plannedLunch &&
      lunchPayer &&
      lunchPayer.delivery !== delivery &&
      !moving.some(({ purpose }) => purpose === "lunch")
    )
      moving.push({
        purpose: "lunch",
        window: plannedLunch.window,
        ordered: false,
      });
    if (moving.length === 0) continue;
    // One ended window makes the engine refuse the whole day.
    if (moving.some(({ window }) => !windowOpen(entry.day, window, clock)))
      continue;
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
  ask_agent_to_add_payer: "Add a way to pay in Settings",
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
