import { setImmediate } from "node:timers/promises";
import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { entrySlot, slotEnded } from "../plan/slots.ts";
import { personToday } from "../plan/weeks.ts";
import { listPeople } from "../queries/home-assistant/list-people.ts";
import { listPlannedItems } from "../queries/list-planned-items.ts";
import { markPlannedItem } from "../queries/mark-planned-item.ts";
import { listSweepContainers } from "../queries/prep/list-sweep-containers.ts";
import { selectContainer } from "../queries/prep/select-container.ts";
import { selectEntryReceipt } from "../queries/prep/select-entry-receipt.ts";
import { selectLedgerEntries } from "../queries/select-ledger-entries.ts";
import { selectPlannedItem } from "../queries/select-planned-item.ts";
import { selectTemplateSlots } from "../queries/select-template-slots.ts";
import { markContainerAte, releaseContainer } from "./containers.ts";

type SweepPerson = Pick<Person, "id" | "timezone" | "day_start_hour">;
type Row = ReturnType<typeof listSweepContainers>[number];

/** Container ids by outcome; 4.3a fills released, eaten and notJudged, the move phase fills the rest. */
export interface SweepResult {
  moved: number[];
  released: number[];
  eaten: number[];
  unfit: number[];
  deferred: number[];
  notJudged: number[];
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "UnknownError";
}

/**
 * Judges one linked container whose slot has ended, reading the item's own template so a
 * changed day type never moves the slot. Returns null when nothing changed.
 */
function judgeContainer(
  scope: WriteScope,
  person: SweepPerson,
  now: Date,
  today: string,
  row: Row,
): "released" | "eaten" | null {
  const database = scopeDatabase(scope);
  const [container] = selectContainer(database, {
    user_id: person.id,
    id: row.id,
  });
  const item =
    row.planned_item_id === null
      ? null
      : selectPlannedItem(database, {
          user_id: person.id,
          id: row.planned_item_id,
        });
  if (
    container?.planned_item_id !== row.planned_item_id ||
    (container.state !== "planned_prep" && container.state !== "fridge") ||
    item?.state !== "planned" ||
    item.template_id === null
  )
    return null;
  const slots = selectTemplateSlots(database, {
    user_id: person.id,
    template_id: item.template_id,
  });
  const slot = slots.find((candidate) => candidate.position === item.position);
  const stamp = now.toISOString();
  const ended =
    item.day < today ||
    (slot !== undefined && slotEnded(slots, slot, item.day, stamp, person));
  if (!ended) return null;
  // An entry stored in another template's slot that holds an item belongs to that item,
  // not to this one by eaten-at time (set_day_type keeps the old template's linked item).
  const heldElsewhere = (entry: {
    slot_template_id: number | null;
    slot_position: number | null;
  }) =>
    entry.slot_template_id !== null &&
    entry.slot_template_id !== item.template_id &&
    listPlannedItems(database, {
      user_id: person.id,
      day: item.day,
      template_id: entry.slot_template_id,
    }).some((other) => other.position === entry.slot_position);
  const entries = selectLedgerEntries(database, {
    user_id: person.id,
    day: item.day,
  }).filter(
    (entry) =>
      entrySlot(slots, entry, person)?.position === item.position &&
      !heldElsewhere(entry),
  );
  if (entries.length === 0) return null;

  // markContainerEaten only matches fridge containers, so a planned_prep container is released.
  const ownFood =
    container.state === "fridge" &&
    entries.some(
      (entry) =>
        entry.food_id === row.batch_food_id &&
        !selectEntryReceipt(database, {
          user_id: person.id,
          intake_entry_id: entry.id,
          mutation_id: entry.client_id,
        }),
    );
  if (!ownFood) {
    releaseContainer(scope, person.id, row.id, stamp);
    return "released";
  }
  const marked = markPlannedItem(
    database,
    { state: "eaten", updated_at: stamp },
    { user_id: person.id, id: item.id, revision: item.revision },
  );
  if (marked.length !== 1)
    throw new Error("Planned item update returned no row");
  markContainerAte(scope, person.id, row.id);
  return "eaten";
}

/** One person's sweep at one sampled instant. A failed container is recorded and not retried. */
export async function sweepContainers(
  database: Database,
  person: SweepPerson,
  now: Date,
  signal: AbortSignal,
): Promise<SweepResult> {
  const today = personToday(person as Person, now);
  const result: SweepResult = {
    moved: [],
    released: [],
    eaten: [],
    unfit: [],
    deferred: [],
    notJudged: [],
  };
  for (const row of listSweepContainers(database, { user_id: person.id })) {
    if (row.item_state !== "planned") continue;
    await setImmediate(undefined, { signal });
    try {
      const verdict = writeTransaction(database, (scope) =>
        judgeContainer(scope, person, now, today, row),
      );
      if (verdict) result[verdict].push(row.id);
    } catch (error) {
      result.notJudged.push(row.id);
      console.error("container_sweep_failed", person.id, errorName(error));
    }
  }
  return result;
}

export function createContainerSweepJob({
  database,
  clock,
  homeAssistant,
}: {
  database: Database;
  clock: { now(): Date };
  homeAssistant?: { refreshAll(): void };
}) {
  return {
    name: "prep-container-sweep",
    schedule: "*/15 * * * *",
    async run({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      const total = { moved: 0, released: 0, eaten: 0, unfit: 0, deferred: 0 };
      let failed = 0;
      for (const person of listPeople(database)) {
        await setImmediate(undefined, { signal });
        try {
          const result = await sweepContainers(
            database,
            person,
            clock.now(),
            signal,
          );
          for (const key of Object.keys(total) as (keyof typeof total)[])
            total[key] += result[key].length;
          failed += result.notJudged.length;
        } catch (error) {
          signal.throwIfAborted();
          failed++;
          console.error("container_sweep_failed", person.id, errorName(error));
        }
      }
      if (total.moved + total.released + total.eaten > 0) {
        try {
          homeAssistant?.refreshAll();
        } catch (error) {
          console.error("home_assistant_refresh_failed", errorName(error));
        }
      }
      if (failed) throw new Error("Container sweep failed");
      return `containers_swept:moved=${total.moved},released=${total.released},eaten=${total.eaten},unfit=${total.unfit},deferred=${total.deferred}`;
    },
  };
}
