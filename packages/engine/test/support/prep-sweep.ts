import { createContainerSweepJob } from "../../src/prep/sweep.ts";
import { planDay } from "./plan-day.ts";
import { seedBatch, seedFridge, type setup } from "./prep-batch.ts";

export const stamp = "2026-01-03T12:00:00.000Z";
export const wednesday = "2026-01-07";
export const afterLunch = "2026-01-07T13:00:00.000Z";
export const code = (
  released: number,
  eaten = 0,
  rest: { moved?: number; unfit?: number; deferred?: number } = {},
) =>
  `containers_swept:moved=${rest.moved ?? 0},released=${released},eaten=${eaten},unfit=${rest.unfit ?? 0},deferred=${rest.deferred ?? 0}`;

export type Setup = Awaited<ReturnType<typeof setup>>;
type Owner = Setup["admin"];
export interface Planted {
  owner: Owner;
  containerId: number;
  item: number;
  foodId: number;
  template: number;
  day: string;
}

export function sweepSetup(users: Setup, now = afterLunch) {
  const { database } = users;
  let current = new Date(now);
  let refreshes = 0;
  let counter = 0;
  const query = (sql: string) => database.prepare(sql);
  const soup = Number(
    query(
      "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (?, 'Example soup', 100, 'estimated')",
    ).run(users.admin.user.id).lastInsertRowid,
  );
  const templateOf = (owner: Owner) =>
    query("SELECT id FROM day_templates WHERE user_id = ? ORDER BY id")
      .pluck()
      .get(owner.user.id) as number;
  /** A container linked to a planned item, seeded by SQL. */
  const plant = (
    owner: Owner,
    options: {
      day: string;
      position?: number;
      state?: "fridge" | "planned_prep";
      spoilBy?: string;
      template?: number;
      twin?: Planted;
    },
  ): Planted => {
    const { twin } = options;
    const { foodId, containerIds } = twin
      ? {
          foodId: twin.foodId,
          containerIds: [
            Number(
              query(
                "INSERT INTO prep_containers (user_id, batch_id, number, state) SELECT user_id, batch_id, number + 1, 'planned_prep' FROM prep_containers WHERE id = ?",
              ).run(twin.containerId).lastInsertRowid,
            ),
          ],
        }
      : seedBatch(database, owner.user.id, {
          name: `Example batch ${++counter}`,
        });
    const containerId = containerIds[0] as number;
    if (options.state !== "planned_prep")
      seedFridge(database, containerId, options.spoilBy ?? "2026-01-10");
    const template = options.template ?? templateOf(owner);
    const item = Number(
      query(
        "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
      ).run(
        owner.user.id,
        options.day,
        template,
        options.position ?? 0,
        foodId,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    query("UPDATE prep_containers SET planned_item_id = ? WHERE id = ?").run(
      item,
      containerId,
    );
    return { owner, containerId, item, foodId, template, day: options.day };
  };
  /** An intake entry in the planted slot (template null: no stored slot); the default food is the batch's own. */
  const log = (
    planted: Planted,
    options: {
      foodId?: number | null;
      position?: number;
      template?: number | null;
      hour?: number;
    } = {},
  ): { id: number; clientId: string } => {
    const template =
      options.template === undefined ? planted.template : options.template;
    const clientId = crypto.randomUUID();
    const id = Number(
      query(
        "INSERT INTO intake_entries (user_id, client_id, food_id, day, eaten_at, name, kcal, provenance, slot_template_id, slot_position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'Example entry', 100, 'estimated', ?, ?, ?, ?)",
      ).run(
        planted.owner.user.id,
        clientId,
        options.foodId === undefined ? planted.foodId : options.foodId,
        planted.day,
        `${planted.day}T${String(options.hour ?? 9).padStart(2, "0")}:00:00.000Z`,
        template,
        template === null ? null : (options.position ?? 0),
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    return { id, clientId };
  };
  const newTemplate = async (
    owner: Owner,
    slots: Parameters<typeof planDay>[3],
  ) => {
    await planDay(database, owner, "UTC", slots);
    return query("SELECT max(id) FROM day_templates").pluck().get() as number;
  };
  /** An item with no container: a holder at someone's slot. */
  const bare = (
    owner: Owner,
    options: { template: number; state: "planned" | "skipped"; foodId: number },
  ) =>
    query(
      "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, state, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 1, ?, ?, ?)",
    ).run(
      owner.user.id,
      wednesday,
      options.template,
      options.foodId,
      options.state,
      stamp,
      stamp,
    );
  /** Swaps which item each container fills, so judging order opposes item order; returns them by item. */
  const swap = (first: Planted, second: Planted): [Planted, Planted] => {
    const relink = (containerId: number, item: number | null) =>
      query("UPDATE prep_containers SET planned_item_id = ? WHERE id = ?").run(
        item,
        containerId,
      );
    relink(first.containerId, null);
    relink(second.containerId, first.item);
    relink(first.containerId, second.item);
    return [
      { ...second, item: first.item, template: first.template },
      { ...first, item: second.item, template: second.template },
    ];
  };
  /** The same time correction edit_intake makes: the entry loses its stored slot. */
  const editTime = (entry: { id: number }, eatenAt: string) =>
    query(
      "UPDATE intake_entries SET eaten_at = ?, slot_template_id = NULL, slot_position = NULL WHERE id = ?",
    ).run(eatenAt, entry.id);
  const credited = (planted: Planted) =>
    query("SELECT eaten_entry_client_id FROM prep_containers WHERE id = ?")
      .pluck()
      .get(planted.containerId);
  const outcome = (planted: Planted) =>
    query(
      "SELECT container.state AS container, container.planned_item_id AS link, item.state AS item FROM prep_containers container, planned_items item WHERE container.id = ? AND item.id = ?",
    ).get(planted.containerId, planted.item);
  const kept = (planted: Planted) => ({
    container: "fridge",
    link: planted.item,
    item: "planned",
  });
  const released = (container = "fridge") => ({
    container,
    link: null,
    item: "skipped",
  });
  const eaten = (planted: Planted) => ({
    container: "eaten",
    link: planted.item,
    item: "eaten",
  });
  /** Where the container sits now, and what became of the item it left. */
  const placement = (planted: Planted) =>
    query(
      "SELECT now.day, now.position, now.state, old.state AS old FROM prep_containers container JOIN planned_items now ON now.id = container.planned_item_id, planned_items old WHERE container.id = ? AND old.id = ?",
    ).get(planted.containerId, planted.item);
  const snapshot = () =>
    [
      "SELECT id, state, revision, planned_item_id, eaten_entry_client_id FROM prep_containers ORDER BY id",
      "SELECT id, state, revision FROM planned_items ORDER BY id",
      "SELECT id, state, revision FROM plan_weeks ORDER BY id",
    ].map((sql) => query(sql).all());
  const job = createContainerSweepJob({
    database,
    clock: { now: () => current },
    homeAssistant: { refreshAll: () => void refreshes++ },
  });
  return {
    soup,
    plant,
    log,
    outcome,
    kept,
    released,
    eaten,
    snapshot,
    placement,
    newTemplate,
    bare,
    swap,
    editTime,
    credited,
    run: (signal = new AbortController().signal) => job.run({ signal }),
    at: (value: string) => {
      current = new Date(value);
    },
    refreshes: () => refreshes,
  };
}
