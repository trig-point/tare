import assert from "node:assert/strict";
import { writeTransaction } from "../src/db.ts";
import { releaseContainer } from "../src/prep/containers.ts";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import {
  buyBatch,
  lunchAndDinner,
  seedBatch,
  seedFridge,
  setup,
} from "./support/prep-batch.ts";

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

async function withBatch(
  context: Parameters<typeof setup>[0],
  mode: "access" | "fallback" = "fallback",
) {
  const users = await setup(context, mode);
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  const food_id = planned.body.batch.food_id as number;
  const place = (day: string, position = 0, extra: object = {}) =>
    json(users.admin, "/api/plan/slot", {
      food_id,
      position,
      day,
      week_revision: users.revision(),
      ...extra,
    });
  const containers = () =>
    users.database
      .prepare(
        "SELECT state, revision, planned_item_id FROM prep_containers WHERE user_id = ? ORDER BY id",
      )
      .raw()
      .all(users.admin.user.id) as [string, number, number | null][];
  const links = () => containers().map(([, , item]) => item);
  const soup = Number(
    users.database
      .prepare(
        "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (?, 'Example soup', 100, 'estimated')",
      )
      .run(users.admin.user.id).lastInsertRowid,
  );
  const act = (
    item: { id: number; revision: number },
    action = "ate",
    mutation_id: string = crypto.randomUUID(),
  ) =>
    json(users.admin, "/api/plan/items/action", {
      item_id: item.id,
      revision: item.revision,
      action,
      mutation_id,
    });
  const switchDayType = async (day: string) => {
    const other = await json(users.admin, "/api/plan/templates", {
      action: "create",
      name: "Other day",
      slots: lunchAndDinner,
    });
    const type = await json(users.admin, "/api/plan/day-types", {
      action: "create",
      name: "Other type",
      template_id: other.body.template.id,
    });
    const changed = await json(users.admin, "/api/plan/day-type", {
      day_type_id: type.body.day_type.id,
      day,
    });
    assert.equal(changed.status, 200);
  };
  const itemState = (id: number) =>
    users.database
      .prepare(
        "SELECT state, food_id, revision FROM planned_items WHERE id = ?",
      )
      .get(id) as { state: string; food_id: number; revision: number };
  return {
    ...users,
    food_id,
    place,
    containers,
    links,
    soup,
    act,
    itemState,
    switchDayType,
  };
}

test("placing a 4-container batch Monday to Thursday links four containers, and a fifth placement is refused and writes nothing", async (context) => {
  const { admin, database, place, links, revision } = await withBatch(context);
  const items: number[] = [];
  for (const day of ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]) {
    const placed = await place(day);
    assert.equal(placed.status, 201);
    items.push(placed.body.item.id);
  }
  assert.deepEqual(links(), items);
  const read = await json(admin, "/api/plan/week-context/2026-01-04");
  assert.equal(read.status, 200);
  assert.deepEqual(
    read.body.batches[0].containers.map(
      (entry: { revision: number; planned_item_id: number }) => [
        entry.revision,
        entry.planned_item_id,
      ],
    ),
    items.map((id) => [2, id]),
  );

  const weekRevision = revision();
  assert.deepEqual(
    await place("2026-01-05", 1),
    refused(409, "batch_fully_placed"),
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM planned_items").pluck().get(),
    4,
  );
  assert.equal(revision(), weekRevision);
  assert.deepEqual(links(), items);
});

test("a placement takes the lowest container that fits, a replay changes nothing, and a day past spoil-by is refused for fridge and planned_prep alike", async (context) => {
  const { database, place, containers } = await withBatch(context);
  seedFridge(database, 2, "2026-01-06");
  const first = await place("2026-01-05");
  const second = await place("2026-01-07");
  assert.deepEqual(containers(), [
    ["planned_prep", 2, first.body.item.id],
    ["fridge", 1, null],
    ["planned_prep", 2, second.body.item.id],
    ["planned_prep", 1, null],
  ]);
  const same = await place("2026-01-05", 0, {
    item_id: first.body.item.id,
    revision: first.body.item.revision,
  });
  assert.equal(same.status, 200);
  assert.equal(containers()[0]?.[1], 2);
  // Prep is 2026-01-04 and the default keep is 4 days: Friday is past both free containers, Thursday fits.
  assert.deepEqual(await place("2026-01-09"), refused(409, "container_spoils"));
  assert.equal((await place("2026-01-08")).status, 201);
  // Only the fridge container is left free now, and its stored spoil-by is before Friday.
  assert.deepEqual(
    await place("2026-01-09", 1),
    refused(409, "container_spoils"),
  );
});

test("a day before the prep day and a serving other than one are refused", async (context) => {
  const { admin, food_id, database, place } = await withBatch(context);
  assert.deepEqual(
    await json(admin, "/api/plan/slot", { food_id, position: 0 }),
    refused(409, "before_prep_day"),
  );
  assert.deepEqual(
    await place("2026-01-05", 0, { servings: 2 }),
    refused(400, "container_servings"),
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM planned_items").pluck().get(),
    0,
  );
});

test("a container whose item ended or whose day no longer selects its template counts as free, and claiming it skips that item", async (context) => {
  const { place, containers, setNow, itemState, links, switchDayType } =
    await withBatch(context);
  const monday = await place("2026-01-05");
  setNow("2026-01-06T09:00:00.000Z");
  const items: number[] = [];
  for (const day of ["2026-01-06", "2026-01-07", "2026-01-08"]) {
    const placed = await place(day);
    assert.equal(placed.status, 201);
    items.push(placed.body.item.id);
  }
  // The three unlinked containers go first; the ended Monday item's container is claimed last.
  assert.equal(links()[0], monday.body.item.id);
  const claimed = await place("2026-01-08", 1);
  assert.equal(claimed.status, 201);
  assert.equal(links()[0], claimed.body.item.id);
  assert.equal(containers()[0]?.[1], 3);
  assert.equal(itemState(monday.body.item.id)?.state, "skipped");

  // A day type change on today unlinks nothing, so today's item stays planned under a template its day no longer selects.
  await switchDayType("2026-01-06");
  assert.equal(itemState(items[0] as number)?.state, "planned");
  const reclaimed = await place("2026-01-07", 1);
  assert.equal(reclaimed.status, 201);
  assert.equal(links()[1], reclaimed.body.item.id);
  assert.equal(itemState(items[0] as number)?.state, "skipped");
});

test("replacing a container's food unlinks it, and a replacement that cannot link keeps the old link", async (context) => {
  const {
    admin,
    database,
    place,
    containers,
    soup,
    act,
    itemState,
    revision,
    setNow,
  } = await withBatch(context);
  const tuesday = await place("2026-01-06");
  assert.equal(containers()[0]?.[1], 2);
  // A second batch with no free container, seeded because plan_batch only reaches the next week.
  const { foodId: otherFood } = seedBatch(database, admin.user.id, {
    name: "Example other",
    state: "discarded",
  });
  const replace = (food_id: number, needs_buying?: boolean) =>
    json(admin, "/api/plan/slot", {
      food_id,
      needs_buying,
      position: 0,
      day: "2026-01-06",
      week_revision: revision(),
      item_id: tuesday.body.item.id,
      revision: tuesday.body.item.revision,
    });
  assert.deepEqual(
    await replace(otherFood),
    refused(409, "batch_fully_placed"),
  );
  assert.deepEqual(containers()[0], ["planned_prep", 2, tuesday.body.item.id]);
  assert.equal(
    itemState(tuesday.body.item.id)?.food_id,
    tuesday.body.item.reference.id,
  );

  const replaced = await replace(soup, false);
  assert.equal(replaced.status, 200);
  assert.deepEqual(containers()[0], ["planned_prep", 3, null]);
  setNow("2026-01-06T09:00:00.000Z");
  assert.equal((await act(replaced.body.item)).status, 200);
  assert.ok(containers().every(([state]) => state !== "eaten"));
});

test("eating a container follows its state: refused while planned_prep, eaten from the fridge, once", async (context) => {
  const { database, place, act, containers, setNow, itemState } =
    await withBatch(context);
  setNow("2026-01-06T09:00:00.000Z");
  const lunch = await place("2026-01-06");
  const before = containers();
  assert.deepEqual(await act(lunch.body.item), {
    status: 409,
    body: { error: { code: "container_not_prepped", issues: ["batch:1"] } },
  });
  const count = (table: string) =>
    database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  assert.deepEqual(
    [
      count("intake_entries"),
      count("meal_actions"),
      itemState(lunch.body.item.id)?.state,
    ],
    [0, 0, "planned"],
  );
  assert.deepEqual(containers(), before);

  seedFridge(database, 1, "2026-01-09");
  const mutation = crypto.randomUUID();
  const ate = await act(lunch.body.item, "ate", mutation);
  assert.equal(ate.status, 200);
  assert.deepEqual(containers()[0], ["eaten", 3, lunch.body.item.id]);
  assert.deepEqual([count("intake_entries"), count("pantry_requests")], [1, 0]);
  const replay = await act(lunch.body.item, "ate", mutation);
  assert.deepEqual(replay, ate);
  assert.equal(containers()[0]?.[1], 3);
});

test("skipping, a changed day type and a saved template unlink the container and leave its state", async (context) => {
  const {
    admin,
    database,
    place,
    act,
    containers,
    links,
    setNow,
    template,
    switchDayType,
  } = await withBatch(context);
  setNow("2026-01-06T09:00:00.000Z");

  const skipped = await place("2026-01-06");
  assert.equal((await act(skipped.body.item, "skip")).status, 200);
  assert.deepEqual(containers()[0], ["planned_prep", 3, null]);

  const thursday = await place("2026-01-08");
  assert.equal(links()[0], thursday.body.item.id);
  await switchDayType("2026-01-08");
  assert.equal(links()[0], null);
  assert.equal(containers()[0]?.[1], 5);

  const lunch = await place("2026-01-06");
  assert.equal(links()[0], lunch.body.item.id);
  const saved = await json(admin, "/api/plan/templates", {
    action: "update",
    id: template,
    name: "Example day",
    slots: lunchAndDinner,
  });
  assert.equal(saved.status, 200);
  assert.equal(links()[0], null);
  const detached = database
    .prepare("SELECT revision FROM planned_items WHERE id = ?")
    .pluck()
    .get(lunch.body.item.id) as number;
  assert.deepEqual(
    await act({ id: lunch.body.item.id, revision: detached }),
    refused(400, "slot_not_found"),
  );
  assert.equal((await place("2026-01-06")).status, 201);
});

test("releaseContainer skips a planned item and frees the container once, only for its owner", async (context) => {
  const { admin, member, database, place, containers, itemState } =
    await withBatch(context);
  const lunch = await place("2026-01-06");
  const release = (userId: number) =>
    writeTransaction(database, (scope) =>
      releaseContainer(scope, userId, 1, "2026-01-03T12:00:00.000Z"),
    );
  release(member.user.id);
  assert.equal(containers()[0]?.[2], lunch.body.item.id);
  release(admin.user.id);
  release(admin.user.id);
  assert.deepEqual(containers()[0], ["planned_prep", 3, null]);
  assert.equal(itemState(lunch.body.item.id)?.state, "skipped");
});

test("MCP carries the batch id of a container that is not prepped", async (context) => {
  const users = await withBatch(context, "access");
  const { admin, database, food_id, template } = users;
  database
    .prepare(
      "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, created_at, updated_at) VALUES (?, '2026-01-01', ?, 0, ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    )
    .run(admin.user.id, template, food_id);
  database
    .prepare("UPDATE prep_containers SET planned_item_id = 1 WHERE id = 1")
    .run();
  const client = await mcpSession(context, users, admin.user.id);
  const result = await client.callTool({
    name: "planned_item_action",
    arguments: {
      item_id: 1,
      revision: 1,
      action: "ate",
      mutation_id: crypto.randomUUID(),
    },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(
    JSON.parse((result.content as { text: string }[])[0]?.text ?? ""),
    { error: { code: "container_not_prepped", issues: ["batch:1"] } },
  );
});

test("a placed batch is a week proposal until prepped", async (context) => {
  const { admin, place, setNow } = await withBatch(context);
  const day = "2026-01-04";
  setNow(`${day}T12:00:00.000Z`);
  const {
    body: { item },
    status,
  } = await place(day);
  assert.equal(status, 201);
  const read = async (path: string) =>
    (await json(admin, `/api/plan/${path}`)).body;
  assert.deepEqual((await read(day)).planned_items, []);
  const week = await read(`week-view/${day}`);
  assert.equal(week.day_plans[0].plan.planned_items[0].proposal, true);
  assert.ok(week.check.data.days[0].totals.kcal > 0);
  const planning = await read(`week-context/${day}`);
  const proposal = planning.day_plans[0].plan.planned_items[0];
  assert.deepEqual([proposal.id, proposal.revision], [item.id, item.revision]);
  await buyBatch(admin, planning.batches[0].id);
  assert.equal(
    (
      await json(admin, "/api/plan/batch/prepped", {
        batch_id: planning.batches[0].id,
        mutation_id: crypto.randomUUID(),
      })
    ).status,
    201,
  );
  assert.equal((await read(day)).planned_items[0].id, item.id);
  assert.equal(
    (await read(`week-view/${day}`)).day_plans[0].plan.planned_items[0]
      .proposal,
    false,
  );
});

test("the day hides a skipped batch item until the batch is prepped", async (context) => {
  const { admin, act, links, place, setNow, soup } = await withBatch(context);
  const day = "2026-01-04";
  setNow(`${day}T12:00:00.000Z`);
  const batch = (await place(day)).body.item;
  const pantry = (await place(day, 1, { food_id: soup, needs_buying: false }))
    .body.item;
  for (const item of [batch, pantry])
    assert.equal((await act(item, "skip")).status, 200);
  assert.ok(links().every((link) => link === null));
  const read = async () =>
    (await json(admin, `/api/plan/${day}`)).body.planned_items;
  assert.deepEqual(
    (await read()).map(({ id }: { id: number }) => id),
    [pantry.id],
  );
  const { body } = await json(admin, `/api/plan/week-context/${day}`);
  await buyBatch(admin, body.batches[0].id);
  assert.equal(
    (
      await json(admin, "/api/plan/batch/prepped", {
        batch_id: body.batches[0].id,
        mutation_id: crypto.randomUUID(),
      })
    ).status,
    201,
  );
  assert.deepEqual(
    (await read()).map(({ id }: { id: number }) => id),
    [batch.id, pantry.id],
  );
});
