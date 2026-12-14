import { loadConfig } from "../../src/config.ts";
import { createOrderQuestionKinds } from "../../src/inbound/questions.ts";
import {
  createContainerSweepJob,
  sweepContainers,
} from "../../src/prep/sweep.ts";
import { selectPerson } from "../../src/queries/select-person.ts";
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
  const clock = { now: () => current };
  const questionKinds = createOrderQuestionKinds({ clock });
  const query = (sql: string) => database.prepare(sql);
  const soups = new Map<number, number>();
  /** Plain food owned by the given person, made on first use. */
  const soupOf = (owner: Owner) => {
    const existing = soups.get(owner.user.id);
    if (existing !== undefined) return existing;
    const created = Number(
      query(
        "INSERT INTO foods (user_id, name, kcal, protein_g, provenance) VALUES (?, 'Example soup', 100, 0, 'estimated')",
      ).run(owner.user.id).lastInsertRowid,
    );
    soups.set(owner.user.id, created);
    return created;
  };
  const soup = soupOf(users.admin);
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
      slot?: "Lunch" | "Dinner";
      kcal?: number;
      protein?: number;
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
    if (!twin) {
      query("UPDATE foods SET kcal = ?, protein_g = ? WHERE id = ?").run(
        options.kcal ?? 600,
        options.protein ?? 60,
        foodId,
      );
      query("UPDATE prep_batches SET slot = ? WHERE food_id = ?").run(
        options.slot ?? "Lunch",
        foodId,
      );
    }
    const containerId = containerIds[0] as number;
    if (options.state !== "planned_prep")
      seedFridge(database, containerId, options.spoilBy ?? "2026-01-06");
    const template = options.template ?? templateOf(owner);
    const item = Number(
      query(
        "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
      ).run(
        owner.user.id,
        options.day,
        template,
        options.position ?? (options.slot === "Dinner" ? 1 : 0),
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
  /** A dinner on each day, so a lunch container brings the day to 2000 kcal limits and 120 g protein only when `kcal` leaves room. */
  const dinners = (owner: Owner, days: string[], kcal = 900, protein = 70) => {
    const food = Number(
      query(
        "INSERT INTO foods (user_id, name, kcal, protein_g, provenance) VALUES (?, 'Example dinner', ?, ?, 'estimated')",
      ).run(owner.user.id, kcal, protein).lastInsertRowid,
    );
    for (const day of days)
      query(
        "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 1, ?, ?)",
      ).run(owner.user.id, day, templateOf(owner), food, stamp, stamp);
  };
  /** Plain food, a meal-kit meal or a skipped row at a slot; `receipt` records the person's own skip. */
  const occupy = (
    owner: Owner,
    day: string,
    position: number,
    options: { meal?: number; skipped?: "person" | "system" } = {},
  ) => {
    const id = Number(
      query(
        "INSERT INTO planned_items (user_id, day, template_id, position, order_meal_id, food_id, servings, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        owner.user.id,
        day,
        templateOf(owner),
        position,
        options.meal ?? null,
        options.meal === undefined ? soupOf(owner) : null,
        options.meal === undefined ? 1 : null,
        options.skipped ? "skipped" : "planned",
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    if (options.skipped === "person")
      query(
        "INSERT INTO meal_actions (user_id, mutation_id, planned_item_id, action, result, created_at) VALUES (?, ?, ?, 'skip', '{}', ?)",
      ).run(owner.user.id, crypto.randomUUID(), id, stamp);
    return id;
  };
  const freeDay = (owner: Owner, day: string) =>
    query(
      "UPDATE plan_week_days SET free = 1 WHERE user_id = ? AND day = ?",
    ).run(owner.user.id, day);
  /** A lunch day with a work payer and one lunch order per listed state, oldest first. */
  const lunchDay = (
    owner: Owner,
    day: string,
    states: string[],
    use: "lunch" | "toss_up" = "lunch",
  ) => {
    const payer = Number(
      query(
        "INSERT INTO plan_payers (user_id, name, daily_cents, weekday_mask, delivery, groceries, lunch) VALUES (?, 'Work', 2500, 127, 'work', 1, 1)",
      ).run(owner.user.id).lastInsertRowid,
    );
    query(
      "UPDATE plan_week_days SET budget_use = ?, lunch_payer_id = ?, lunch_start_minute = 600, lunch_end_minute = 690, lunch_estimate_cents = 2000 WHERE user_id = ? AND day = ?",
    ).run(use, payer, owner.user.id, day);
    const weekId = query(
      "SELECT week_id FROM plan_week_days WHERE user_id = ? AND day = ?",
    )
      .pluck()
      .get(owner.user.id, day);
    for (const state of states)
      query(
        "INSERT INTO plan_order_intents (user_id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state, created_at) VALUES (?, ?, ?, 'lunch', ?, 600, 690, 2000, ?, ?)",
      ).run(owner.user.id, weekId, day, payer, state, stamp);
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
    ).get(planted.containerId, planted.item) as {
      day: string;
      position: number;
      state: string;
      old: string;
    };
  /** What the move phase may change besides containers and items. */
  const orders = () =>
    [
      "SELECT day, state, cancelled_at FROM plan_order_intents ORDER BY id",
      "SELECT day, free, budget_use, lunch_payer_id, lunch_estimate_cents FROM plan_week_days ORDER BY day",
      "SELECT kind, status, answer FROM questions WHERE kind <> 'freeze_container' ORDER BY id",
    ].map((sql) => query(sql).all());
  const snapshot = () =>
    [
      "SELECT id, state, revision, planned_item_id, eaten_entry_client_id FROM prep_containers ORDER BY id",
      "SELECT id, state, revision FROM planned_items ORDER BY id",
      "SELECT id, state, revision FROM plan_weeks ORDER BY id",
    ].map((sql) => query(sql).all());
  /** One person's structured result, for the container ids the job's code string hides. */
  const outcomeOf = (owner: Owner) => {
    const person = selectPerson(database, { id: owner.user.id });
    if (!person) throw new Error("Example person is missing");
    return sweepContainers(
      database,
      person,
      current,
      loadConfig({ DATABASE_URL: ":memory:" }),
      questionKinds,
      new AbortController().signal,
    );
  };
  /** The person's freeze notices, oldest first. */
  const notices = (owner: Owner) =>
    query(
      "SELECT id, status, subject_ref, prompt FROM questions WHERE user_id = ? AND kind = 'freeze_container' ORDER BY id",
    ).all(owner.user.id) as {
      id: number;
      status: string;
      subject_ref: string;
      prompt: string;
    }[];
  const job = createContainerSweepJob({
    database,
    clock,
    questionKinds,
    config: loadConfig({ DATABASE_URL: ":memory:" }),
    homeAssistant: { refreshAll: () => void refreshes++ },
  });
  return {
    soup,
    soupOf,
    notices,
    plant,
    templateOf,
    dinners,
    occupy,
    freeDay,
    lunchDay,
    orders,
    outcomeOf,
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
