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
