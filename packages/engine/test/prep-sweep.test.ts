import assert from "node:assert/strict";
import { createContainerSweepJob } from "../src/prep/sweep.ts";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import {
  lunchAndDinner,
  seedBatch,
  seedFridge,
  setup,
} from "./support/prep-batch.ts";

const stamp = "2026-01-03T12:00:00.000Z";
const wednesday = "2026-01-07";
const afterLunch = "2026-01-07T13:00:00.000Z";
const code = (released: number, eaten = 0) =>
  `containers_swept:moved=0,released=${released},eaten=${eaten},unfit=0,deferred=0`;

type Setup = Awaited<ReturnType<typeof setup>>;
type Owner = Pick<Setup["admin"], "user">;
interface Planted {
  owner: Owner;
  containerId: number;
  item: number;
  foodId: number;
  template: number;
  day: string;
}

function sweepSetup(users: Setup, now = afterLunch) {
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
  /** An intake entry in the planted slot; the default food is the batch's own. */
  const log = (
    planted: Planted,
    options: {
      foodId?: number | null;
      position?: number;
      template?: number;
    } = {},
  ): { id: number; clientId: string } => {
    const clientId = crypto.randomUUID();
    const id = Number(
      query(
        "INSERT INTO intake_entries (user_id, client_id, food_id, day, eaten_at, name, kcal, provenance, slot_template_id, slot_position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'Example entry', 100, 'estimated', ?, ?, ?, ?)",
      ).run(
        planted.owner.user.id,
        clientId,
        options.foodId === undefined ? planted.foodId : options.foodId,
        planted.day,
        `${planted.day}T09:00:00.000Z`,
        options.template ?? planted.template,
        options.position ?? 0,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    return { id, clientId };
  };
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
  const snapshot = () =>
    [
      "SELECT id, state, revision, planned_item_id FROM prep_containers ORDER BY id",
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
    run: () => job.run({ signal: new AbortController().signal }),
    at: (value: string) => {
      current = new Date(value);
    },
    refreshes: () => refreshes,
  };
}

test("off-plan intake in an ended slot releases the container and leaves the week revision alone", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const lunch = sweep.plant(users.admin, { day: wednesday });
  sweep.log(lunch, { foodId: sweep.soup });
  const week = users.revision();
  const before = users.database
    .prepare("SELECT revision FROM prep_containers WHERE id = ?")
    .pluck()
    .get(lunch.containerId) as number;

  assert.equal(await sweep.run(), code(1));
  assert.deepEqual(sweep.outcome(lunch), sweep.released());
  assert.equal(
    users.database
      .prepare("SELECT revision FROM prep_containers WHERE id = ?")
      .pluck()
      .get(lunch.containerId),
    before + 1,
  );
  assert.equal(users.revision(), week);
});

test("each kind of intake is judged on its own past day, and a day with nothing logged keeps its link", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const owner = users.admin;
  const sideDish = sweep.plant(owner, { day: "2026-01-01" });
  sweep.log(sideDish);
  sweep.log(sideDish, { foodId: sweep.soup });
  const noFood = sweep.plant(owner, { day: "2026-01-02" });
  sweep.log(noFood, { foodId: null });
  const receipted = sweep.plant(owner, { day: "2026-01-05" });
  const entry = sweep.log(receipted);
  const other = sweep.plant(owner, { day: "2026-01-05", position: 1 });
  users.database
    .prepare(
      "INSERT INTO meal_actions (user_id, mutation_id, planned_item_id, action, intake_entry_id, result, created_at) VALUES (?, ?, ?, 'ate', ?, '{}', ?)",
    )
    .run(owner.user.id, entry.clientId, other.item, entry.id, stamp);
  const prepping = sweep.plant(owner, {
    day: "2026-01-06",
    state: "planned_prep",
  });
  sweep.log(prepping);
  const nothing = sweep.plant(owner, { day: "2026-01-04" });
  const lunchToday = sweep.plant(owner, { day: wednesday });

  assert.equal(await sweep.run(), code(3, 1));
  assert.deepEqual(sweep.outcome(sideDish), sweep.eaten(sideDish));
  assert.deepEqual(sweep.outcome(noFood), sweep.released());
  assert.deepEqual(sweep.outcome(receipted), sweep.released());
  assert.deepEqual(sweep.outcome(prepping), sweep.released("planned_prep"));
  assert.deepEqual(sweep.outcome(nothing), sweep.kept(nothing));
  assert.deepEqual(sweep.outcome(lunchToday), sweep.kept(lunchToday));
});

test("today's slot is judged only after it ends", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users, "2026-01-07T11:00:00.000Z");
  const lunch = sweep.plant(users.admin, { day: wednesday });
  sweep.log(lunch);
  const dinner = sweep.plant(users.admin, { day: wednesday, position: 1 });
  sweep.log(dinner, { position: 1 });

  assert.equal(await sweep.run(), code(0));
  assert.deepEqual(sweep.outcome(lunch), sweep.kept(lunch));
  sweep.at(afterLunch);
  assert.equal(await sweep.run(), code(0, 1));
  assert.deepEqual(sweep.outcome(lunch), sweep.eaten(lunch));
  assert.deepEqual(sweep.outcome(dinner), sweep.kept(dinner));
});

test("a past day is judged under the item's own template when today's day type differs", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const dinner = sweep.plant(users.admin, { day: "2026-01-05", position: 1 });
  sweep.log(dinner, { position: 1, foodId: sweep.soup });
  await planDay(users.database, users.admin, "UTC", [
    { name: "Only", start_minute: 0, end_minute: 1440, share: 100 },
  ]);

  assert.equal(await sweep.run(), code(1));
  assert.deepEqual(sweep.outcome(dinner), sweep.released());
});

test("after rollover with a later day start, a container eaten in the last slot of its spoil-by day is marked eaten", async (context) => {
  const users = await setup(context);
  users.database.prepare("UPDATE users SET day_start_hour = 4").run();
  const sweep = sweepSetup(users, "2026-01-08T03:30:00.000Z");
  const dinner = sweep.plant(users.admin, {
    day: wednesday,
    position: 1,
    spoilBy: wednesday,
  });
  sweep.log(dinner, { position: 1 });

  assert.equal(await sweep.run(), code(0));
  assert.deepEqual(sweep.outcome(dinner), sweep.kept(dinner));
  sweep.at("2026-01-08T04:00:00.000Z");
  assert.equal(await sweep.run(), code(0, 1));
  assert.deepEqual(sweep.outcome(dinner), sweep.eaten(dinner));
});

test("a rerun changes no revision, and Home Assistant refreshes once after a change and not after an empty run", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  for (const day of ["2026-01-05", "2026-01-06"])
    sweep.log(sweep.plant(users.admin, { day }), { foodId: sweep.soup });

  assert.equal(await sweep.run(), code(2));
  assert.equal(sweep.refreshes(), 1);
  const settled = sweep.snapshot();
  assert.equal(await sweep.run(), code(0));
  assert.deepEqual(sweep.snapshot(), settled);
  assert.equal(sweep.refreshes(), 1);
});

test("a person's intake never releases another person's container", async (context) => {
  const users = await setup(context);
  await planDay(users.database, users.member, "UTC", lunchAndDinner);
  const sweep = sweepSetup(users);
  const own = sweep.plant(users.admin, { day: "2026-01-05" });
  const theirs = sweep.plant(users.member, { day: "2026-01-05" });
  sweep.log(own, { foodId: sweep.soup });

  assert.equal(await sweep.run(), code(1));
  assert.deepEqual(sweep.outcome(own), sweep.released());
  assert.deepEqual(sweep.outcome(theirs), sweep.kept(theirs));
});

test("a container that fails is not judged, the rest still run, and the job fails after the loop", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const broken = sweep.plant(users.admin, { day: "2026-01-05" });
  const fine = sweep.plant(users.admin, { day: "2026-01-06" });
  for (const planted of [broken, fine])
    sweep.log(planted, { foodId: sweep.soup });
  users.database.exec(
    `CREATE TRIGGER block_release BEFORE UPDATE ON prep_containers WHEN OLD.id = ${broken.containerId} BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
  );

  await assert.rejects(sweep.run(), { message: "Container sweep failed" });
  assert.deepEqual(sweep.outcome(broken), sweep.kept(broken));
  assert.deepEqual(sweep.outcome(fine), sweep.released());
});

test("one own-food entry marks only the container under the template it was logged in", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const old = sweep.plant(users.admin, { day: wednesday });
  await planDay(users.database, users.admin, "UTC", lunchAndDinner);
  const replacement = users.database
    .prepare("SELECT max(id) FROM day_templates")
    .pluck()
    .get() as number;
  const current = sweep.plant(users.admin, {
    day: wednesday,
    template: replacement,
    twin: old,
  });
  sweep.log(current);
  const alone = sweep.plant(users.admin, { day: "2026-01-06" });
  sweep.log(alone, { template: replacement });

  assert.equal(await sweep.run(), code(0, 2));
  assert.deepEqual(sweep.outcome(current), sweep.eaten(current));
  assert.deepEqual(sweep.outcome(old), sweep.kept(old));
  assert.deepEqual(sweep.outcome(alone), sweep.eaten(alone));
});
