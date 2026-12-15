import { setImmediate } from "node:timers/promises";
import type { Database } from "better-sqlite3";
import { writeTransaction } from "../db.ts";
import { localDay } from "../logging/day.ts";
import { OperationError } from "../operations/registry.ts";
import { listPeople } from "../queries/home-assistant/list-people.ts";
import { listClosableIntents } from "../queries/plan-orders/list-closable-intents.ts";
import { selectLatestClaim } from "../queries/plan-orders/select-latest-claim.ts";
import type { QuestionKind } from "../questions/kinds.ts";
import { requireIntent } from "./order-claims.ts";
import {
  type IntentEvent,
  type IntentState,
  moveIntent,
} from "./order-lifecycle.ts";
import { askAboutUncertainOrder } from "./order-questions.ts";
import { windowInstants } from "./order-window.ts";

interface ClosablePerson {
  readonly id: number;
  readonly timezone: string;
  readonly day_start_hour: number;
}

interface ClosableIntent {
  readonly state: string;
  readonly day: string;
  readonly start_minute: number;
  readonly end_minute: number;
}

/** Matches `list-closable-intents.sql`; an intent that has left these states is not this job's to move. */
const closableStates: ReadonlySet<string> = new Set([
  "unapproved",
  "approved",
  "awaiting_confirm",
  "claimable",
  "placing",
]);

/**
 * The move a closed window forces, or null while it is open or the intent is no longer closable.
 * A placing intent ends with its claim's stored window; a stored window that no longer maps to
 * instants ends with its plan day.
 */
function closingMove(
  person: ClosablePerson,
  intent: ClosableIntent,
  claimWindowEnd: string | null,
  now: Date,
): { event: IntentEvent; to: IntentState } | null {
  if (!closableStates.has(intent.state)) return null;
  const placing = intent.state === "placing";
  let ended: boolean;
  if (placing) {
    if (claimWindowEnd === null) throw new Error("Placing intent has no claim");
    ended = now.getTime() >= Date.parse(claimWindowEnd);
  } else {
    try {
      const { end } = windowInstants(
        person,
        intent.day,
        intent.start_minute,
        intent.end_minute,
      );
      ended = now.getTime() >= end.getTime();
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      ended =
        intent.day <
        localDay(now.toISOString(), person.timezone, person.day_start_hour);
    }
  }
  if (!ended) return null;
  return placing
    ? { event: "window_closes_no_result", to: "uncertain" }
    : { event: "window_closes", to: "cancelled" };
}

const claimWindowEnd = (database: Database, userId: number, intentId: number) =>
  selectLatestClaim(database, { user_id: userId, intent_id: intentId })
    ?.window_end ?? null;

/** Moves one person's intents whose window has ended and returns how many moved; one bad intent never stops the rest. */
export function closeWindowsForPerson(
  database: Database,
  person: ClosablePerson,
  now: Date,
  questionKinds?: ReadonlyMap<string, QuestionKind>,
): { closed: number; failed: number } {
  let closed = 0;
  let failed = 0;
  for (const row of listClosableIntents(database, { user_id: person.id })) {
    try {
      const claimEnd =
        row.state === "placing"
          ? claimWindowEnd(database, person.id, row.id)
          : null;
      if (!closingMove(person, row, claimEnd, now)) continue;
      // The intent is read again under the write lock, so an agent move made after listing wins.
      const moved = writeTransaction(database, () => {
        const intent = requireIntent(database, person.id, row.id);
        const move = closingMove(
          person,
          intent,
          claimWindowEnd(database, person.id, intent.id),
          now,
        );
        if (!move) return false;
        moveIntent(database, intent, { ...move, at: now.toISOString() });
        if (move.to === "uncertain")
          askAboutUncertainOrder(database, intent, now, questionKinds);
        return true;
      });
      if (moved) closed++;
    } catch (error) {
      failed++;
      console.error(
        "order_window_close_failed",
        person.id,
        error instanceof Error ? error.name : "UnknownError",
      );
    }
  }
  return { closed, failed };
}

export function createOrderWindowCloseJob({
  database,
  clock,
  questionKinds,
}: {
  database: Database;
  clock: { now(): Date };
  questionKinds?: ReadonlyMap<string, QuestionKind>;
}) {
  return {
    name: "plan-order-window-close",
    schedule: "* * * * *",
    async run({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      let closed = 0;
      let failed = 0;
      for (const person of listPeople(database)) {
        await setImmediate(undefined, { signal });
        const result = closeWindowsForPerson(
          database,
          person,
          clock.now(),
          questionKinds,
        );
        closed += result.closed;
        failed += result.failed;
      }
      if (failed) throw new Error("Order window close failed");
      return `order_windows_closed:${closed}`;
    },
  };
}
