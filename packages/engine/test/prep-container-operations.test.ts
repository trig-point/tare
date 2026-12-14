import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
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
  const { admin, database, containerId, itemId, container, itemState } =
    await withFridgeContainer(context);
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
  assert.deepEqual(
    await json(member, operationPath("discard"), {
      mutation_id: crypto.randomUUID(),
      container_id: second,
      revision: before.revision,
    }),
    { status: 404, body: { error: { code: "container_not_found" } } },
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
