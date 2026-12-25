import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  canonicalInstant,
  localDay,
  personDayAt,
  shiftDay,
} from "../logging/day.ts";
import { selectPerson } from "../queries/select-person.ts";
import { upsertSignal } from "../queries/upsert-signal.ts";
import { selectBottleWater } from "../queries/water/select-bottle-water.ts";
import { signalVocabulary } from "../signals/vocabulary.ts";

const CLOCK_SKEW_MS = 5 * 60 * 1000;
const SOURCE = "waterh";

const instant = zod.string().transform((value, context) => {
  try {
    return canonicalInstant(value);
  } catch {
    context.addIssue({ code: "custom", message: "invalid_time" });
    return zod.NEVER;
  }
});
const amount = signalVocabulary.water.value;
const messageSchema = zod.object({
  from: instant,
  drinks: zod.array(
    zod.object({ id: zod.string().min(1), time: instant, ml: amount }),
  ),
});
type Message = zod.infer<typeof messageSchema>;

function parseMessage(payload: Buffer): Message | null {
  try {
    return messageSchema.parse(JSON.parse(payload.toString()));
  } catch {
    return null;
  }
}

export type WaterResult =
  | { status: "stored" | "unchanged" | "ignored" }
  | { status: "invalid_input" | "failed"; reason: string };

export function createWaterSubscriber({
  database,
  topic: baseTopic,
  users,
  clock,
  log = console.error,
  onStored = () => {},
}: {
  database: Database;
  topic: string;
  users: ReadonlyMap<string, number>;
  clock: { now(): Date };
  log?: (code: string, detail?: string) => void;
  onStored?: () => void;
}) {
  const invalid = (reason: string): WaterResult => {
    log("water_message_invalid", reason);
    return { status: "invalid_input", reason };
  };

  // Returns how many days changed, or why the whole message is refused.
  function store(userId: number, message: Message, now: Date) {
    const person = selectPerson(database, { id: userId });
    if (!person) throw new Error("Mapped person missing");
    const at = (time: string) =>
      personDayAt(time, person.timezone, person.day_start_hour);
    const totals = new Map<string, number>();
    const seen = new Set<string>();
    for (const drink of message.drinks) {
      if (seen.has(drink.id)) continue;
      seen.add(drink.id);
      const { day } = at(drink.time);
      totals.set(day, (totals.get(day) ?? 0) + drink.ml);
    }
    if ([...totals.values()].some((total) => !amount.safeParse(total).success))
      return "day_over_limit";
    // A day that began before the list did would be stored short.
    const first = at(message.from);
    const from =
      first.start.toISOString() < message.from
        ? shiftDay(first.day, 1)
        : first.day;
    const to = localDay(
      now.toISOString(),
      person.timezone,
      person.day_start_hour,
    );
    const owner = { user_id: userId };
    const stored = new Map(
      selectBottleWater(database, { ...owner, from, to }).map((row) => [
        row.day,
        row.value,
      ]),
    );
    let changed = 0;
    for (const day of new Set([...stored.keys(), ...totals.keys()])) {
      const total = totals.get(day) ?? 0;
      if (day < from || day > to || stored.get(day) === total) continue;
      upsertSignal(database, {
        ...owner,
        day,
        metric: "water",
        value: total,
        source: SOURCE,
        updated_at: now.toISOString(),
      });
      changed++;
    }
    return changed;
  }

  return (payload: Buffer, topic: string): WaterResult => {
    if (topic === `${baseTopic}/status`) return { status: "ignored" };
    const userId = users.get(topic.slice(baseTopic.length + 1));
    if (topic === baseTopic || userId === undefined)
      return invalid("unknown_person");
    const message = parseMessage(payload);
    if (!message) return invalid("bad_message");
    const now = clock.now();
    const latest = new Date(now.getTime() + CLOCK_SKEW_MS).toISOString();
    if (
      message.from > latest ||
      message.drinks.some((drink) => drink.time > latest)
    )
      return invalid("future_time");
    let outcome: number | string;
    try {
      outcome = writeTransaction(database, () => store(userId, message, now));
    } catch (error) {
      const reason = error instanceof Error ? error.name : "UnknownError";
      log("water_message_failed", reason);
      return { status: "failed", reason };
    }
    if (typeof outcome === "string") return invalid(outcome);
    if (outcome === 0) return { status: "unchanged" };
    onStored();
    return { status: "stored" };
  };
}
