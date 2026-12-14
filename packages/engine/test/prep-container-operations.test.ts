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
