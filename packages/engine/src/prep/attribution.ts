import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { entryRank } from "../plan/slots.ts";
import { listOpenDayContainers } from "../queries/prep/list-open-day-containers.ts";
import { listReservedEntries } from "../queries/prep/list-reserved-entries.ts";
import { selectEntryReceipt } from "../queries/prep/select-entry-receipt.ts";
import {
  type SelectLedgerEntriesResult,
  selectLedgerEntries,
} from "../queries/select-ledger-entries.ts";
import {
  type SelectTemplateSlotsResult,
  selectTemplateSlots,
} from "../queries/select-template-slots.ts";

type DayEntry = Pick<
  SelectLedgerEntriesResult,
  | "id"
  | "client_id"
  | "food_id"
  | "eaten_at"
  | "slot_template_id"
  | "slot_position"
>;

export interface OpenItem {
  containerId: number;
  state: "planned_prep" | "fridge";
  foodId: number;
  itemId: number;
  templateId: number;
  position: number;
}

export interface DayAttribution {
  /** Per open container: the client id of the entry it claims, the entries landing in its slot, and whether any of them is release evidence. */
  containers: Map<
    number,
    { credit: string | null; landing: DayEntry[]; evidence: boolean }
  >;
}

/**
 * Gives each own-food entry to at most one open fridge item for one person and day. One scan
 * over every item and entry pair, ordered by rank, then eaten-at, then entry id, then item id
 * descending; each item and entry is used once. The item id is a fixed tie-break, not the latest
 * placement, because planSlot and moveContainer reuse item rows. Every open fridge item claims
 * whether or not its slot has ended, so the result never depends on which container is judged.
 */
export function attributeDay({
  person,
  entries,
  receipted,
  open,
  reserved,
  slots,
}: {
  person: Pick<Person, "timezone" | "day_start_hour">;
  entries: DayEntry[];
  receipted: ReadonlySet<number>;
  open: OpenItem[];
  reserved: ReadonlySet<string>;
  slots: ReadonlyMap<number, SelectTemplateSlotsResult[]>;
}): DayAttribution {
  const ranked = (item: OpenItem, entry: DayEntry) => {
    const templateSlots = slots.get(item.templateId) ?? [];
    const slot = templateSlots.find(
      (candidate) => candidate.position === item.position,
    );
    return slot ? entryRank(templateSlots, slot, entry, person) : null;
  };
  const isOwn = (item: OpenItem, entry: DayEntry) =>
    !receipted.has(entry.id) &&
    entry.food_id !== null &&
    entry.food_id === item.foodId;

  const edges = open
    .filter((item) => item.state === "fridge")
    .flatMap((item) =>
      entries
        .filter((entry) => isOwn(item, entry) && !reserved.has(entry.client_id))
        .map((entry) => ({ item, entry, rank: ranked(item, entry) }))
        .filter(
          (edge): edge is typeof edge & { rank: 1 | 2 | 3 } =>
            edge.rank !== null,
        ),
    )
    .toSorted(
      (left, right) =>
        left.rank - right.rank ||
        left.entry.eaten_at.localeCompare(right.entry.eaten_at) ||
        left.entry.id - right.entry.id ||
        right.item.itemId - left.item.itemId,
    );
  const claimedBy = new Map<number, number>();
  const claims = new Map<number, DayEntry>();
  for (const { item, entry } of edges) {
    if (claims.has(item.containerId) || claimedBy.has(entry.id)) continue;
    claims.set(item.containerId, entry);
    claimedBy.set(entry.id, item.containerId);
  }

  const containers: DayAttribution["containers"] = new Map();
  for (const item of open) {
    const landing = entries.filter((entry) => ranked(item, entry) !== null);
    // A meal-action entry is receipted, so it stays release evidence: eating the new container
    // through planned_item_action releases the old same-food one, and log_food keeps it.
    const evidence = landing.some((entry) => {
      const credited =
        reserved.has(entry.client_id) ||
        (claimedBy.has(entry.id) &&
          claimedBy.get(entry.id) !== item.containerId);
      return !(isOwn(item, entry) && credited);
    });
    containers.set(item.containerId, {
      credit: claims.get(item.containerId)?.client_id ?? null,
      landing,
      evidence,
    });
  }
  return { containers };
}

/** Reads one day's entries, receipts, open containers and reserved entries, then attributes them. */
export function readDayAttribution(
  database: Database,
  person: Pick<Person, "id" | "timezone" | "day_start_hour">,
  day: string,
): DayAttribution {
  const entries = selectLedgerEntries(database, {
    user_id: person.id,
    day: day,
  });
  const open: OpenItem[] = [];
  for (const candidate of listOpenDayContainers(database, {
    user_id: person.id,
    day: day,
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
    [...new Set(open.map(({ templateId }) => templateId))].map((templateId) => [
      templateId,
      selectTemplateSlots(database, {
        user_id: person.id,
        template_id: templateId,
      }),
    ]),
  );
  return attributeDay({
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
        day,
      }).flatMap((reservation) =>
        reservation.client_id === null ? [] : [reservation.client_id],
      ),
    ),
    slots: templateSlots,
  });
}
