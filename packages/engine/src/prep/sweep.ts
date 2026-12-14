import { setImmediate } from "node:timers/promises";
import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { slotEnded } from "../plan/slots.ts";
import type { readPlanLimits } from "../plan/weeks.ts";
import { personToday } from "../plan/weeks.ts";
import { listPeople } from "../queries/home-assistant/list-people.ts";
import { markPlannedItem } from "../queries/mark-planned-item.ts";
import { listOpenDayContainers } from "../queries/prep/list-open-day-containers.ts";
import { listReservedEntries } from "../queries/prep/list-reserved-entries.ts";
import { listSweepContainers } from "../queries/prep/list-sweep-containers.ts";
import { markContainerEatenByEntry } from "../queries/prep/mark-container-eaten-by-entry.ts";
import { selectContainer } from "../queries/prep/select-container.ts";
import { selectEntryReceipt } from "../queries/prep/select-entry-receipt.ts";
import { selectLedgerEntries } from "../queries/select-ledger-entries.ts";
import { selectPlannedItem } from "../queries/select-planned-item.ts";
import { selectTemplateSlots } from "../queries/select-template-slots.ts";
import { attributeDay, type OpenItem } from "./attribution.ts";
import { releaseContainer } from "./containers.ts";
import { moveUnplaced } from "./moves.ts";

type Row = ReturnType<typeof listSweepContainers>[number];

/**
 * Container ids by outcome. `unfit` holds only containers whose search for a slot finished in
 * the last pass, so a notice built on it never names a deferred or unchecked container.
 * `notJudged` holds the failed ones and those a missing limit kept from the move phase.
 */
export interface SweepResult {
  moved: number[];
  released: number[];
  eaten: number[];
  unfit: number[];
  deferred: number[];
  notJudged: number[];
  failed: number[];
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "UnknownError";
}

/**
 * Judges one linked container whose slot has ended, reading the item's own template so a
 * changed day type never moves the slot. The day's attribution is rebuilt inside the
 * transaction, and only this container's verdict is applied. Returns null when nothing changed.
 */
function judgeContainer(
  scope: WriteScope,
  person: Person,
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
  // A move, meal action or day-type change can land between the list read and this transaction.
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

  const entries = selectLedgerEntries(database, {
    user_id: person.id,
    day: item.day,
  });
  const open: OpenItem[] = [];
  for (const candidate of listOpenDayContainers(database, {
    user_id: person.id,
    day: item.day,
  })) {
    const { state, template_id, position } = candidate;
    if (
      (state === "planned_prep" || state === "fridge") &&
      template_id !== null &&
      position !== null
    )
      open.push({
        containerId: candidate.id,
        state,
        foodId: candidate.batch_food_id,
        itemId: candidate.item_id,
        templateId: template_id,
        position,
      });
  }
  const templateSlots = new Map(
    open.map(({ templateId }) => [
      templateId,
      selectTemplateSlots(database, {
        user_id: person.id,
        template_id: templateId,
      }),
    ]),
  );
  const attribution = attributeDay({
    person,
    entries,
    receipted: new Set(
      entries
        .filter((entry) =>
          selectEntryReceipt(database, {
            user_id: person.id,
            intake_entry_id: entry.id,
            mutation_id: entry.client_id,
          }),
        )
        .map((entry) => entry.id),
    ),
    open,
    reserved: new Set(
      listReservedEntries(database, {
        user_id: person.id,
        day: item.day,
      }).flatMap((reservation) =>
        reservation.client_id === null ? [] : [reservation.client_id],
      ),
    ),
    slots: templateSlots,
  });
  const verdict = attribution.containers.get(row.id);
  if (!verdict) return null;

  if (verdict.credit !== null) {
    const marked = markPlannedItem(
      database,
      { state: "eaten", updated_at: stamp },
      { user_id: person.id, id: item.id, revision: item.revision },
    );
    if (marked.length !== 1)
      throw new Error("Planned item update returned no row");
    const credited = markContainerEatenByEntry(
      database,
      { client_id: verdict.credit },
      { user_id: person.id, id: row.id },
    );
    if (credited.length !== 1) throw new Error("Container eat returned no row");
    return "eaten";
  }
  if (!verdict.evidence) return null;
  releaseContainer(scope, person.id, row.id, stamp);
  return "released";
}

function emptyResult(): SweepResult {
  return {
    moved: [],
    released: [],
    eaten: [],
    unfit: [],
    deferred: [],
    notJudged: [],
    failed: [],
  };
}

/** One person's sweep at one sampled instant: judge ended slots, then move what is left unplaced. A caller passing `result` keeps what committed if an abort cuts the sweep short. A failed container is recorded and not retried. */
export async function sweepContainers(
  database: Database,
  person: Person,
  now: Date,
  config: Parameters<typeof readPlanLimits>[3],
  signal: AbortSignal,
  result: SweepResult = emptyResult(),
): Promise<SweepResult> {
  const today = personToday(person, now);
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
      result.failed.push(row.id);
      console.error("container_sweep_failed", person.id, errorName(error));
    }
  }
  await moveUnplaced(database, person, now, today, config, signal, result);
  return result;
}

export function createContainerSweepJob({
  database,
  clock,
  config,
  homeAssistant,
}: {
  database: Database;
  clock: { now(): Date };
  config: Parameters<typeof readPlanLimits>[3];
  homeAssistant?: { refreshAll(): void };
}) {
  return {
    name: "prep-container-sweep",
    schedule: "*/15 * * * *",
    async run({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      const total = { moved: 0, released: 0, eaten: 0, unfit: 0, deferred: 0 };
      let failed = 0;
      try {
        for (const person of listPeople(database)) {
          await setImmediate(undefined, { signal });
          const result = emptyResult();
          try {
            await sweepContainers(
              database,
              person,
              clock.now(),
              config,
              signal,
              result,
            );
          } catch (error) {
            signal.throwIfAborted();
            failed++;
            console.error(
              "container_sweep_failed",
              person.id,
              errorName(error),
            );
          } finally {
            for (const key of Object.keys(total) as (keyof typeof total)[])
              total[key] += result[key].length;
            failed += result.failed.length;
          }
        }
      } finally {
        // An abort mid-run still leaves committed changes that Home Assistant must show.
        if (total.moved + total.released + total.eaten > 0) {
          try {
            homeAssistant?.refreshAll();
          } catch (error) {
            console.error("home_assistant_refresh_failed", errorName(error));
          }
        }
      }
      if (failed) throw new Error("Container sweep failed");
      return `containers_swept:moved=${total.moved},released=${total.released},eaten=${total.eaten},unfit=${total.unfit},deferred=${total.deferred}`;
    },
  };
}
