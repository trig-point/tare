import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { planDay } from "./support/plan-day.ts";
import { lunchAndDinner, setup } from "./support/prep-batch.ts";
import {
  afterLunch,
  code,
  type Planted,
  sweepSetup,
  wednesday,
} from "./support/prep-sweep.ts";

const [thursday, friday, saturday] = ["2026-01-08", "2026-01-09", "2026-01-10"];
const moved = (
  count: number,
  rest: { unfit?: number; deferred?: number } = {},
) => code(0, 0, { moved: count, ...rest });

/** A lunch container on a past day with nothing logged; Friday and Saturday have dinners, so Thursday is the one under test. */
async function arrange(
  context: Parameters<typeof setup>[0],
  options: { at?: string; spoilBy?: string } = {},
) {
  const users = await setup(context);
  const sweep = sweepSetup(users, options.at ?? afterLunch);
  const owner = users.admin;
  sweep.dinners(owner, [friday, saturday]);
  const lunch = sweep.plant(owner, {
    day: "2026-01-06",
    spoilBy: options.spoilBy ?? saturday,
  });
  return { users, sweep, owner, lunch };
}

const rows: {
  name: string;
  at?: string;
  lands: string;
  arrange(sweep: ReturnType<typeof sweepSetup>, owner: Planted["owner"]): void;
}[] = [
  {
    name: "the earliest day that passes",
    lands: thursday,
    arrange: (sweep, owner) => sweep.dinners(owner, [thursday]),
  },
  {
    name: "a day over the kcal ceiling is skipped",
    lands: friday,
    arrange: (sweep, owner) => sweep.dinners(owner, [thursday], 1800),
  },
  {
    name: "a free day is skipped",
    lands: friday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.freeDay(owner, thursday);
    },
  },
  {
    name: "a slot the person skipped is skipped",
    lands: friday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.occupy(owner, thursday, 0, { skipped: "person" });
    },
  },
  {
    name: "a slot vacated by a move or a day-type change is a target",
    lands: thursday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.occupy(owner, thursday, 0, { skipped: "system" });
    },
  },
  {
    name: "a replanned slot with an old skipped row is a target",
    lands: thursday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.occupy(owner, thursday, 0, { skipped: "person" });
      sweep.occupy(owner, thursday, 0, { skipped: "system" });
    },
  },
  {
    name: "ordinary food is never bumped",
    lands: friday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.occupy(owner, thursday, 0);
    },
  },
  {
    name: "another container is never bumped",
    lands: friday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.plant(owner, { day: thursday, spoilBy: saturday });
    },
  },
  {
    name: "a toss-up day passes with the planned lunch and with an order at the slot's share",
    lands: thursday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday], 900, 90);
      sweep.lunchDay(owner, thursday, [], "toss_up");
    },
  },
  {
    name: "a toss-up day that fails with an order at the slot's share is skipped",
    lands: friday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [thursday]);
      sweep.lunchDay(owner, thursday, [], "toss_up");
    },
  },
  {
    name: "a slot with logged intake is skipped",
    at: "2026-01-07T10:00:00.000Z",
    lands: thursday,
    arrange(sweep, owner) {
      sweep.dinners(owner, [wednesday, thursday]);
      sweep.log(
        {
          owner,
          containerId: 0,
          item: 0,
          foodId: sweep.soup,
          template: sweep.templateOf(owner),
          day: wednesday,
        },
        { foodId: sweep.soup },
      );
    },
  },
];

for (const row of rows)
  test(`a container moves to ${row.name}`, async (context) => {
    const { users, sweep, owner, lunch } = await arrange(context, {
      at: row.at,
    });
    row.arrange(sweep, owner);
    const week = users.revision();

    assert.equal(await sweep.run(), moved(1));
    assert.equal(sweep.placement(lunch).day, row.lands);
    assert.equal(users.revision(), week);
  });

test("a draft week is a target, a rerun changes no revision, and the old item is skipped", async (context) => {
  const { users, sweep, owner, lunch } = await arrange(context);
  sweep.dinners(owner, [thursday]);

  assert.equal(
    users.database.prepare("SELECT state FROM plan_weeks").pluck().get(),
    "draft",
  );
  assert.equal(await sweep.run(), moved(1));
  assert.deepEqual(sweep.placement(lunch), {
    day: thursday,
    position: 0,
    state: "planned",
    old: "skipped",
  });
  const settled = sweep.snapshot();
  assert.equal(await sweep.run(), code(0));
  assert.deepEqual(sweep.snapshot(), settled);
});

test("two containers and one slot go to the sooner spoil-by, and the other is unfit", async (context) => {
  const { sweep, owner, lunch } = await arrange(context, { spoilBy: saturday });
  sweep.dinners(owner, [thursday]);
  const sooner = sweep.plant(owner, { day: "2026-01-05", spoilBy: thursday });
  // Friday and Saturday dinners are taken away so Thursday is the only fit.
  sweep.freeDay(owner, friday);
  sweep.freeDay(owner, saturday);

  const result = await sweep.outcomeOf(owner);
  assert.equal(sweep.placement(sooner).day, thursday);
  assert.equal(result.moved.length, 1);
  assert.deepEqual(result.unfit, [lunch.containerId]);
  assert.equal(sweep.placement(lunch).old, "planned");
});

test("a container that fits only after a later one moves is retried in the same run, in spoil-by order", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const owner = users.admin;
  users.database
    .prepare(
      "UPDATE plan_settings SET kcal_ceiling = 1500, protein_floor_g = 1",
    )
    .run();
  const kit = await orderMeal(
    users.database,
    owner,
    thursday,
    2,
    "2026-01-03T12:00:00.000Z",
  );
  sweep.occupy(owner, thursday, 0, { meal: kit });
  sweep.occupy(owner, thursday, 1, { meal: kit });
  const lunch = sweep.plant(owner, {
    day: "2026-01-06",
    spoilBy: friday,
    kcal: 1000,
  });
  const dinner = sweep.plant(owner, {
    day: "2026-01-06",
    spoilBy: saturday,
    slot: "Dinner",
    kcal: 300,
  });

  const result = await sweep.outcomeOf(owner);
  assert.deepEqual(result.moved, [dinner.containerId, lunch.containerId]);
  assert.deepEqual(result.unfit, []);
  assert.equal(sweep.placement(lunch).day, thursday);
});

test("a meal-kit dinner gives way to a container and the meal stays on hand", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const owner = users.admin;
  const kit = await orderMeal(
    users.database,
    owner,
    thursday,
    2,
    "2026-01-03T12:00:00.000Z",
  );
  sweep.occupy(owner, thursday, 0);
  sweep.occupy(owner, thursday, 1, { meal: kit });
  const dinner = sweep.plant(owner, {
    day: "2026-01-06",
    spoilBy: saturday,
    slot: "Dinner",
    protein: 120,
  });
  const onHand = () =>
    users.database
      .prepare("SELECT quantity FROM order_meals WHERE id = ?")
      .pluck()
      .get(kit);

  assert.equal(await sweep.run(), moved(1));
  assert.deepEqual(
    [sweep.placement(dinner).day, sweep.placement(dinner).position],
    [thursday, 1],
  );
  assert.equal(onHand(), 2);
});

const lunchRows = [
  {
    name: "an order that can still be cancelled is cancelled and the day's budget use becomes none",
    states: ["approved"],
    lands: thursday,
    state: "cancelled",
    use: "none",
  },
  {
    name: "a lunch day with no live order is bumped with nothing to cancel",
    states: [],
    lands: thursday,
    state: undefined,
    use: "none",
  },
  {
    name: "a live order beside a placed one blocks the bump",
    states: ["approved", "placed"],
    lands: friday,
    state: "approved",
    use: "lunch",
  },
] as const;

for (const row of lunchRows)
  test(`on a lunch day ${row.name}`, async (context) => {
    const { sweep, owner, lunch } = await arrange(context);
    sweep.dinners(owner, [thursday]);
    sweep.lunchDay(owner, thursday, [...row.states]);
    const before = sweep.orders();

    assert.equal(await sweep.run(), moved(1));
    assert.equal(sweep.placement(lunch).day, row.lands);
    const [intents, days] = sweep.orders() as {
      state: string;
      budget_use: string;
      lunch_payer_id: number | null;
    }[][];
    assert.equal(intents?.[0]?.state, row.state);
    assert.equal(
      days?.find((day) => day.budget_use === row.use)?.lunch_payer_id !== null,
      row.use === "lunch",
    );
    if (row.lands === friday) assert.deepEqual(sweep.orders(), before);
  });

test("an answered Yes keeps the day's order and budget use on every run", async (context) => {
  const { users, sweep, owner, lunch } = await arrange(context);
  sweep.dinners(owner, [thursday]);
  sweep.lunchDay(owner, thursday, ["approved"], "lunch");
  users.database
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, answer, created_at, answered_at) VALUES (?, 'order_lunch_today', ?, 'Order lunch today?', '{}', 'answered', '{\"action\":\"yes\"}', ?, ?)",
    )
    .run(
      owner.user.id,
      thursday,
      "2026-01-03T12:00:00.000Z",
      "2026-01-03T12:00:00.000Z",
    );
  const before = sweep.orders();

  assert.equal(await sweep.run(), moved(1));
  assert.equal(sweep.placement(lunch).day, friday);
  assert.equal(await sweep.run(), code(0));
  assert.deepEqual(sweep.orders(), before);
});

test("a dinner moves onto a placed-lunch day without touching the order", async (context) => {
  const { users, sweep, owner } = await arrange(context);
  const dinner = sweep.plant(owner, {
    day: "2026-01-05",
    spoilBy: saturday,
    slot: "Dinner",
    protein: 90,
  });
  sweep.lunchDay(owner, thursday, ["placed"]);
  const before = sweep.orders();

  assert.equal(await sweep.run(), moved(2));
  assert.deepEqual(
    [sweep.placement(dinner).day, sweep.placement(dinner).position],
    [thursday, 1],
  );
  assert.deepEqual(sweep.orders(), before);
  assert.ok(users);
});

test("a failed check rolls back the cancelled order, its open question, the payer fields and every revision", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const owner = users.admin;
  sweep.dinners(owner, [thursday], 1800);
  sweep.lunchDay(owner, thursday, ["awaiting_confirm"]);
  const lunch = sweep.plant(owner, { day: "2026-01-06", spoilBy: thursday });
  users.database
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'confirm_order', ?, 'Confirm?', '{}', 'open', ?)",
    )
    .run(
      owner.user.id,
      String(
        users.database
          .prepare("SELECT id FROM plan_order_intents")
          .pluck()
          .get(),
      ),
      "2026-01-03T12:00:00.000Z",
    );
  const before = [sweep.snapshot(), sweep.orders()];

  const result = await sweep.outcomeOf(owner);
  assert.deepEqual(result.unfit, [lunch.containerId]);
  assert.deepEqual([sweep.snapshot(), sweep.orders()], before);
});

test("a slot named Lunch matches a batch slot named lunch", async (context) => {
  const { users, sweep, owner } = await arrange(context);
  sweep.dinners(owner, [thursday]);
  users.database.prepare("UPDATE prep_batches SET slot = ' lunch '").run();

  assert.equal(await sweep.run(), moved(1));
});

test("limits unavailable moves nothing and fails nothing", async (context) => {
  const { users, sweep, owner, lunch } = await arrange(context);
  sweep.dinners(owner, [thursday]);
  users.database.exec(
    "DELETE FROM target_results; DELETE FROM profiles; DELETE FROM weights; UPDATE plan_settings SET kcal_ceiling = NULL",
  );

  const result = await sweep.outcomeOf(owner);
  assert.deepEqual([result.moved, result.unfit, result.failed], [[], [], []]);
  assert.deepEqual(result.notJudged, [lunch.containerId]);
  assert.equal(await sweep.run(), code(0));
});

test("a dead link in a closed prior week moves and its stale item is skipped", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const owner = users.admin;
  sweep.dinners(owner, [thursday]);
  const old = sweep.plant(owner, { day: "2026-01-02", spoilBy: saturday });

  assert.equal(await sweep.run(), moved(1));
  assert.deepEqual(
    [sweep.placement(old).day, sweep.placement(old).old],
    [thursday, "skipped"],
  );
});

for (const logged of [false, true])
  test(`after a template change today, a linked dinner ${logged ? "with its slot's intake waits for its verdict" : "moves under the new template"}`, async (context) => {
    const users = await setup(context);
    const sweep = sweepSetup(users);
    const owner = users.admin;
    const dinner = sweep.plant(owner, {
      day: wednesday,
      spoilBy: saturday,
      slot: "Dinner",
      protein: 200,
    });
    if (logged) sweep.log(dinner, { position: 1 });
    await sweep.newTemplate(owner, [
      { name: "Dinner", start_minute: 0, end_minute: 1440, share: 100 },
    ]);

    assert.equal(await sweep.run(), logged ? code(0) : moved(1));
    if (!logged)
      assert.deepEqual(
        [sweep.placement(dinner).day, sweep.placement(dinner).old],
        [wednesday, "skipped"],
      );
  });

const calendarRows = [
  {
    name: "a cache fetched exactly one hour before the tick",
    fetched: "2026-01-07T12:00:00.000Z",
    status: "no_match",
    deferred: 1,
  },
  {
    name: "an unavailable refresh",
    fetched: "2026-01-07T12:01:00.000Z",
    status: "unavailable",
    deferred: 1,
  },
  {
    name: "a fresh match with no day type",
    fetched: "2026-01-07T12:01:00.000Z",
    status: "no_match",
    deferred: 0,
  },
] as const;

for (const row of calendarRows)
  test(`the move phase is ${row.deferred ? "deferred after" : "not deferred after"} ${row.name}`, async (context) => {
    const { users, sweep, owner, lunch } = await arrange(context);
    sweep.dinners(owner, [thursday]);
    const live = sweep.plant(owner, {
      day: wednesday,
      position: 1,
      spoilBy: saturday,
    });
    users.database
      .prepare(
        "INSERT INTO calendar_settings (user_id, feed_url, enabled, revision, created_at, updated_at) VALUES (?, 'https://example.com/feed.ics', 1, 1, ?, ?)",
      )
      .run(owner.user.id, row.fetched, row.fetched);
    users.database
      .prepare(
        "INSERT INTO calendar_cache (user_id, day, timezone, day_start_hour, revision, status, fetched_at) VALUES (?, ?, 'UTC', 0, 1, ?, ?)",
      )
      .run(owner.user.id, wednesday, row.status, row.fetched);

    const result = await sweep.outcomeOf(owner);
    assert.deepEqual(result.deferred, row.deferred ? [lunch.containerId] : []);
    assert.deepEqual(result.moved, row.deferred ? [] : [lunch.containerId]);
    assert.equal(sweep.placement(live).old, "planned");
  });

test("two people's containers move on their own plans", async (context) => {
  const { users, sweep, owner, lunch } = await arrange(context);
  sweep.dinners(owner, [thursday]);
  await planDay(users.database, users.member, "UTC", lunchAndDinner);
  const theirs = sweep.plant(users.member, {
    day: "2026-01-06",
    spoilBy: saturday,
  });

  assert.equal(await sweep.run(), moved(1, { unfit: 1 }));
  assert.equal(sweep.placement(lunch).day, thursday);
  assert.equal(sweep.placement(theirs).old, "planned");
});

test("a container whose judging failed in this run is neither moved nor unfit", async (context) => {
  const { users, sweep, owner, lunch } = await arrange(context);
  sweep.dinners(owner, [thursday]);
  sweep.log(lunch);
  users.database.exec(
    "CREATE TRIGGER block_eat BEFORE UPDATE ON prep_containers WHEN NEW.state = 'eaten' BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );

  const result = await sweep.outcomeOf(owner);
  assert.deepEqual(
    [
      result.failed,
      result.notJudged,
      result.moved,
      result.unfit,
      result.deferred,
    ],
    [[lunch.containerId], [lunch.containerId], [], [], []],
  );
  assert.equal(sweep.placement(lunch).old, "planned");
});

/** A dinner linked to today's old template, which a new one-slot template then replaces. */
async function afterTemplateChange(
  context: Parameters<typeof setup>[0],
  options: { spoilBy?: string; protein?: number } = {},
) {
  const users = await setup(context);
  const sweep = sweepSetup(users);
  const owner = users.admin;
  const dinner = sweep.plant(owner, {
    day: wednesday,
    spoilBy: options.spoilBy ?? saturday,
    slot: "Dinner",
    protein: options.protein ?? 200,
  });
  return { users, sweep, owner, dinner };
}
const oneSlot = (name: string) => [
  { name, start_minute: 0, end_minute: 1440, share: 100 },
];

test("after a template change today, other food in the old slot does not hold a dinner back", async (context) => {
  const { sweep, owner, dinner } = await afterTemplateChange(context);
  sweep.log(dinner, { position: 1, foodId: sweep.soup });
  await sweep.newTemplate(owner, oneSlot("Dinner"));

  assert.equal(await sweep.run(), moved(1));
  assert.equal(sweep.placement(dinner).old, "skipped");
});

test("after a template change today, an ended old slot whose own-food entry is reserved does not hold a lunch back", async (context) => {
  const {
    users,
    sweep,
    owner,
    dinner: lunch,
  } = await afterTemplateChange(context);
  users.database.exec("UPDATE prep_batches SET slot = 'Lunch'");
  users.database.exec("UPDATE planned_items SET position = 0");
  const entry = sweep.log(lunch, { position: 0 });
  const other = sweep.plant(owner, { day: "2026-01-06", twin: lunch });
  users.database
    .prepare(
      "UPDATE prep_containers SET state = 'eaten', eaten_entry_client_id = ? WHERE id = ?",
    )
    .run(entry.clientId, other.containerId);
  await sweep.newTemplate(owner, oneSlot("Lunch"));

  assert.equal(await sweep.run(), moved(1));
  assert.equal(sweep.placement(lunch).old, "skipped");
});

test("a container that spoils today reaches unfit when nothing fits, even with other food in its old slot", async (context) => {
  const { sweep, owner, dinner } = await afterTemplateChange(context, {
    spoilBy: wednesday,
    protein: 60,
  });
  sweep.log(dinner, { position: 1, foodId: sweep.soup });
  await sweep.newTemplate(owner, oneSlot("Dinner"));

  const result = await sweep.outcomeOf(owner);
  assert.deepEqual([result.moved, result.unfit], [[], [dinner.containerId]]);
});
