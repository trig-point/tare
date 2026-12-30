import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { json } from "./support/pantry-fake.ts";
import { seedFridge, setup } from "./support/prep-batch.ts";

async function withFridgeContainer(context: Parameters<typeof setup>[0]) {
  const users = await setup(context);
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  const containerIds = planned.body.batch.container_ids as number[];
  const containerId = containerIds[0] as number;
  seedFridge(users.database, containerId, "2026-01-10");
  const placed = await json(users.admin, "/api/plan/slot", {
    food_id: planned.body.batch.food_id,
    position: 0,
    day: "2026-01-05",
    week_revision: users.revision(),
  });
  assert.equal(placed.status, 201);
  const container = (id = containerId) =>
    users.database
      .prepare(
        "SELECT state, revision, spoil_by, planned_item_id FROM prep_containers WHERE id = ?",
      )
      .get(id) as {
      state: string;
      revision: number;
      spoil_by: string | null;
      planned_item_id: number | null;
    };
  const itemState = (id: number) =>
    users.database
      .prepare("SELECT state FROM planned_items WHERE id = ?")
      .pluck()
      .get(id);
  return {
    ...users,
    containerId,
    itemId: placed.body.item.id as number,
    container,
    itemState,
  };
}

test("freezing a fridge container skips its item and bumps it once, and a replay writes nothing", async (context) => {
  const {
    admin,
    database,
    containerId,
    itemId,
    container,
    itemState,
    revision,
  } = await withFridgeContainer(context);
  const before = container();
  assert.deepEqual([before.state, before.planned_item_id], ["fridge", itemId]);
  const weekRevision = revision();
  const mutation_id = crypto.randomUUID();
  const body = {
    mutation_id,
    container_id: containerId,
    revision: before.revision,
  };

  const frozen = await json(admin, "/api/prep/containers/freeze", body);
  assert.equal(frozen.status, 200);
  assert.deepEqual(frozen.body, {
    container_id: containerId,
    state: "frozen",
    revision: before.revision + 1,
    planned_item_id: null,
  });
  assert.deepEqual(container(), {
    state: "frozen",
    revision: before.revision + 1,
    spoil_by: null,
    planned_item_id: null,
  });
  assert.equal(itemState(itemId), "skipped");
  assert.equal(revision(), weekRevision);

  const written = database
    .prepare("SELECT COUNT(*) FROM prep_container_actions")
    .pluck()
    .get();
  const replay = await json(admin, "/api/prep/containers/freeze", body);
  assert.deepEqual(replay, frozen);
  assert.deepEqual(container(), {
    state: "frozen",
    revision: before.revision + 1,
    spoil_by: null,
    planned_item_id: null,
  });
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM prep_container_actions")
      .pluck()
      .get(),
    written,
  );
});

const operationPath = (name: string) => `/api/prep/containers/${name}`;

test("a discard releases the item and works from each allowed state, and each refused state names its code", async (context) => {
  const {
    admin,
    database,
    containerId,
    itemId,
    container,
    itemState,
    revision,
  } = await withFridgeContainer(context);
  const weekRevision = revision();
  const [planned, frozen, eaten] = [
    containerId + 1,
    containerId + 2,
    containerId + 3,
  ];
  database
    .prepare("UPDATE prep_containers SET state = 'frozen' WHERE id = ?")
    .run(frozen);
  database
    .prepare(
      "UPDATE prep_containers SET state = 'eaten', spoil_by = '2026-01-09' WHERE id = ?",
    )
    .run(eaten);
  const send = (name: string, id: number) =>
    json(admin, operationPath(name), {
      mutation_id: crypto.randomUUID(),
      container_id: id,
      revision: container(id).revision,
    });
  const refused = (code: string) => ({
    status: 409,
    body: { error: { code } },
  });

  for (const id of [planned, frozen, eaten])
    assert.deepEqual(
      await send("freeze", id),
      refused("container_not_in_fridge"),
    );
  assert.deepEqual(
    await send("discard", eaten),
    refused("container_not_discardable"),
  );

  for (const id of [containerId, planned, frozen]) {
    const before = container(id).revision;
    const result = await send("discard", id);
    assert.deepEqual(result.body, {
      container_id: id,
      state: "discarded",
      revision: before + 1,
      planned_item_id: null,
    });
  }
  assert.equal(itemState(itemId), "skipped");
  assert.equal(revision(), weekRevision);
  assert.deepEqual(
    await send("discard", planned),
    refused("container_not_discardable"),
  );
  assert.deepEqual(
    await send("freeze", planned),
    refused("container_not_in_fridge"),
  );
});

test("a replay survives a revision change, a changed request is a conflict, and a stale revision or foreign container is refused", async (context) => {
  const { admin, member, database, containerId, container } =
    await withFridgeContainer(context);
  const second = containerId + 1;
  const mutation_id = crypto.randomUUID();
  const frozen = await json(admin, operationPath("freeze"), {
    mutation_id,
    container_id: containerId,
    revision: container().revision,
  });
  assert.equal(frozen.status, 200);

  const replay = await json(admin, operationPath("freeze"), {
    mutation_id,
    container_id: containerId,
    revision: 99,
  });
  assert.deepEqual(replay, frozen);
  const conflict = {
    status: 409,
    body: { error: { code: "mutation_conflict" } },
  };
  assert.deepEqual(
    await json(admin, operationPath("discard"), {
      mutation_id,
      container_id: containerId,
      revision: 1,
    }),
    conflict,
  );
  assert.deepEqual(
    await json(admin, operationPath("freeze"), {
      mutation_id,
      container_id: second,
      revision: 1,
    }),
    conflict,
  );

  assert.deepEqual(
    await json(admin, operationPath("discard"), {
      mutation_id: crypto.randomUUID(),
      container_id: second,
      revision: container(second).revision + 1,
    }),
    { status: 409, body: { error: { code: "stale_revision" } } },
  );
  const before = container(second);
  const target = { day: "2026-01-06", position: 0 };
  for (const [name, extra] of [
    ["discard", {}],
    ["freeze", {}],
    ["move", target],
  ] as const)
    assert.deepEqual(
      await json(member, operationPath(name), {
        mutation_id: crypto.randomUUID(),
        container_id: second,
        revision: before.revision,
        ...extra,
      }),
      { status: 404, body: { error: { code: "container_not_found" } } },
      name,
    );
  assert.deepEqual(container(second), before);
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM prep_container_actions")
      .pluck()
      .get(),
    1,
  );
});

async function withMoves(context: Parameters<typeof setup>[0]) {
  const fixture = await withFridgeContainer(context);
  const { admin, database, containerId, container, revision } = fixture;
  const foodId = database
    .prepare("SELECT food_id FROM prep_batches")
    .pluck()
    .get() as number;
  const template = database
    .prepare("SELECT id FROM day_templates WHERE user_id = ?")
    .pluck()
    .get(admin.user.id) as number;
  const move = (id: number, day: string, position: number, extra = {}) =>
    json(admin, operationPath("move"), {
      mutation_id: crypto.randomUUID(),
      container_id: id,
      revision: container(id).revision,
      day,
      position,
      ...extra,
    });
  const place = (food_id: number, day: string, position: number, extra = {}) =>
    json(admin, "/api/plan/slot", {
      food_id,
      position,
      day,
      week_revision: revision(),
      ...extra,
    });
  const snapshot = () => ({
    items: database.prepare("SELECT * FROM planned_items ORDER BY id").all(),
    containers: database
      .prepare("SELECT * FROM prep_containers ORDER BY id")
      .all(),
    week: revision(),
  });
  return { ...fixture, containerId, foodId, template, move, place, snapshot };
}

const refusal = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

test("a move to a later slot places the food, skips the slot it left, bumps the container once and leaves the week revision", async (context) => {
  const {
    admin,
    database,
    containerId,
    itemId,
    foodId,
    move,
    container,
    itemState,
    revision,
    place,
  } = await withMoves(context);
  const soup = Number(
    database
      .prepare(
        "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (1, 'Example soup', 100, 'estimated')",
      )
      .run().lastInsertRowid,
  );
  const ordinary = await place(soup, "2026-01-07", 0, {
    servings: 2,
    needs_buying: true,
  });
  assert.equal(ordinary.status, 201);
  const weekRevision = revision();
  const before = container().revision;

  const replaced = await move(containerId, "2026-01-07", 0);
  assert.equal(replaced.status, 200);
  assert.deepEqual(replaced.body, {
    container_id: containerId,
    state: "fridge",
    revision: before + 1,
    planned_item_id: ordinary.body.item.id,
  });
  assert.deepEqual(
    database
      .prepare(
        "SELECT food_id, servings, state, purchase FROM planned_items WHERE id = ?",
      )
      .get(ordinary.body.item.id),
    { food_id: foodId, servings: 1, state: "planned", purchase: null },
  );
  assert.equal(itemState(itemId), "skipped");
  assert.equal(revision(), weekRevision);

  const inserted = await move(containerId, "2026-01-07", 1);
  assert.equal(inserted.status, 200);
  assert.equal(itemState(ordinary.body.item.id), "skipped");
  assert.equal(container().planned_item_id, inserted.body.planned_item_id);

  // No live placement: any slot that has not ended will do.
  const unplaced = await move(containerId + 1, "2026-01-05", 1);
  assert.equal(unplaced.status, 200);
  assert.equal(unplaced.body.state, "planned_prep");
  const added = database
    .prepare(
      "SELECT id, food_id, servings, state, day, position FROM planned_items WHERE id = ?",
    )
    .get(unplaced.body.planned_item_id);
  assert.deepEqual(added, {
    id: unplaced.body.planned_item_id,
    food_id: foodId,
    servings: 1,
    state: "planned",
    day: "2026-01-05",
    position: 1,
  });
  assert.equal(container(containerId + 1).planned_item_id, added.id);

  const mealId = await orderMeal(
    database,
    admin,
    "2026-01-02",
    1,
    "2026-01-03T12:00:00.000Z",
  );
  const kit = await json(admin, "/api/plan/slot", {
    meal_id: mealId,
    position: 0,
    day: "2026-01-08",
    week_revision: revision(),
  });
  assert.equal(kit.status, 201);
  const bumped = await move(containerId, "2026-01-08", 0);
  assert.equal(bumped.body.planned_item_id, kit.body.item.id);
  assert.deepEqual(
    database
      .prepare(
        "SELECT order_meal_id, food_id, servings, state FROM planned_items WHERE id = ?",
      )
      .get(kit.body.item.id),
    { order_meal_id: null, food_id: foodId, servings: 1, state: "planned" },
  );
  const onHand = (await (await admin.request("/api/meals/on-hand")).json())
    .meals as { id: number }[];
  assert.ok(onHand.some((meal) => meal.id === mealId));
});

test("each refused move target names its code and leaves both slots unchanged", async (context) => {
  const {
    admin,
    database,
    containerId,
    template,
    move,
    place,
    foodId,
    snapshot,
    setNow,
    container,
  } = await withMoves(context);
  const ordered = await place(foodId, "2026-01-06", 0);
  assert.equal(ordered.status, 201);
  database
    .prepare(
      "INSERT INTO intake_entries (user_id, client_id, day, eaten_at, name, kcal, provenance, slot_template_id, slot_position, created_at, updated_at) VALUES (?, ?, '2026-01-08', '2026-01-08T13:00:00.000Z', 'Example snack', 100, 'estimated', ?, 1, '2026-01-03T12:00:00.000Z', '2026-01-03T12:00:00.000Z')",
    )
    .run(admin.user.id, crypto.randomUUID(), template);
  database
    .prepare(
      "UPDATE prep_containers SET state = 'frozen', spoil_by = NULL, planned_item_id = NULL WHERE id = ?",
    )
    .run(containerId + 3);
  const unlinked = containerId + 2;
  const refuses = async (
    id: number,
    day: string,
    position: number,
    status: number,
    code: string,
  ) => {
    const before = snapshot();
    assert.deepEqual(
      await move(id, day, position),
      refusal(status, code),
      code,
    );
    assert.deepEqual(snapshot(), before, code);
  };
  const cases: [number, string, number, number, string][] = [
    [containerId, "2026-01-05", 0, 409, "container_already_in_slot"],
    [containerId, "2026-01-04", 1, 409, "slot_not_later"],
    [containerId, "2026-01-06", 0, 409, "slot_holds_container"],
    [containerId, "2026-01-08", 1, 409, "slot_has_intake"],
    [containerId, "2026-01-05", 9, 400, "slot_not_found"],
    [containerId, "2026-01-02", 0, 409, "day_in_past"],
    [containerId, "2026-01-20", 0, 409, "day_outside_open_weeks"],
    [unlinked, "2026-01-03", 1, 409, "before_prep_day"],
    [containerId + 3, "2026-01-07", 0, 409, "container_not_movable"],
  ];
  for (const [id, day, position, status, code] of cases)
    await refuses(id, day, position, status, code);
  // Only a planned container is held to its prep day.
  seedFridge(database, unlinked, "2026-01-10");
  assert.equal((await move(unlinked, "2026-01-03", 1)).status, 200);
  for (const [state, spoilBy] of [
    ["eaten", "2026-01-09"],
    ["discarded", null],
  ]) {
    database
      .prepare(
        "UPDATE prep_containers SET state = ?, spoil_by = ? WHERE id = ?",
      )
      .run(state, spoilBy, containerId + 3);
    await refuses(
      containerId + 3,
      "2026-01-07",
      0,
      409,
      "container_not_movable",
    );
  }

  // The same day: a later slot is fine, going back is not.
  assert.equal((await move(containerId, "2026-01-05", 1)).status, 200);
  await refuses(containerId, "2026-01-05", 0, 409, "slot_not_later");

  // The spoil-by day itself is allowed; the day after is not.
  database
    .prepare("UPDATE prep_containers SET spoil_by = '2026-01-06' WHERE id = ?")
    .run(containerId);
  await refuses(containerId, "2026-01-07", 0, 409, "container_spoils");
  assert.equal((await move(containerId, "2026-01-06", 1)).status, 200);

  // Lunch ends at noon: the minute before still takes a move, noon does not.
  setNow("2026-01-05T11:59:00.000Z");
  assert.equal((await move(unlinked, "2026-01-05", 0)).status, 200);
  setNow("2026-01-05T12:00:00.000Z");
  await refuses(containerId + 1, "2026-01-05", 0, 409, "slot_ended");
  setNow("2026-01-05T13:00:00.000Z");
  await refuses(containerId + 1, "2026-01-05", 0, 409, "slot_ended");

  // A link to a skipped item is dead, so the container counts as unplaced and may go earlier.
  database
    .prepare("UPDATE planned_items SET state = 'skipped' WHERE id = ?")
    .run(container(containerId + 1).planned_item_id);
  assert.equal((await move(containerId + 1, "2026-01-05", 1)).status, 200);

  database
    .prepare("DELETE FROM default_day_types WHERE user_id = ?")
    .run(admin.user.id);
  await refuses(containerId + 1, "2026-01-07", 0, 409, "no_day_type");
});

test("a move whose target write matches no row is a conflict, not a server error", async (context) => {
  const { database, containerId, move, place, snapshot } =
    await withMoves(context);
  const soup = Number(
    database
      .prepare(
        "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (1, 'Example soup', 100, 'estimated')",
      )
      .run().lastInsertRowid,
  );
  assert.equal(
    (await place(soup, "2026-01-07", 0, { needs_buying: false })).status,
    201,
  );
  // Makes the update of the occupied slot match no row, as a lost race would.
  database.exec(
    "CREATE TRIGGER ignore_food_change BEFORE UPDATE OF food_id ON planned_items BEGIN SELECT RAISE(IGNORE); END",
  );
  const before = snapshot();
  assert.deepEqual(
    await move(containerId, "2026-01-07", 0),
    refusal(409, "stale_revision"),
  );
  assert.deepEqual(snapshot(), before);
});

test("a move replays by mutation id in any case, and a different day or position under it is a conflict", async (context) => {
  const { containerId, move, container } = await withMoves(context);
  const mutation_id = crypto.randomUUID();
  const first = await move(containerId, "2026-01-06", 0, { mutation_id });
  assert.equal(first.status, 200);
  const settled = container();
  assert.deepEqual(
    await move(containerId, "2026-01-06", 0, {
      mutation_id: mutation_id.toUpperCase(),
      revision: 1,
    }),
    first,
  );
  for (const [day, position] of [
    ["2026-01-06", 1],
    ["2026-01-07", 0],
  ] as const)
    assert.deepEqual(
      await move(containerId, day, position, { mutation_id }),
      refusal(409, "mutation_conflict"),
      day,
    );
  assert.deepEqual(container(), settled);
});
