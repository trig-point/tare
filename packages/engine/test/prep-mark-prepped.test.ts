import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "./support/hang-ceiling.ts";
import { json, pantryHarness } from "./support/pantry-fake.ts";
import { setup } from "./support/prep-batch.ts";

/** A planned 4-container batch whose rice and chicken inputs are both bound in the pantry. */
async function withBatch(context: TestContext) {
  const harness = await pantryHarness(context, undefined, "fallback");
  const users = await setup(context, "fallback", harness);
  harness.bind("food", users.rice, 7);
  harness.bind("source_food", users.chicken, 9);
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  const batchId = planned.body.batch.id as number;
  const containerIds = planned.body.batch.container_ids as number[];
  const prep = (body: object = {}, person = users.admin) =>
    json(person, "/api/plan/batch/prepped", {
      mutation_id: crypto.randomUUID(),
      batch_id: batchId,
      ...body,
    });
  const containers = () =>
    users.database
      .prepare(
        "SELECT state, spoil_by, revision, planned_item_id FROM prep_containers WHERE batch_id = ? ORDER BY number",
      )
      .all(batchId) as {
      state: string;
      spoil_by: string | null;
      revision: number;
      planned_item_id: number | null;
    }[];
  const requests = () =>
    users.database
      .prepare(
        "SELECT client_id, state, quantity, prep_batch_id FROM pantry_requests ORDER BY client_id",
      )
      .all() as {
      client_id: string;
      state: string;
      quantity: number;
      prep_batch_id: number | null;
    }[];
  return {
    ...harness,
    ...users,
    batchId,
    containerIds,
    prep,
    containers,
    requests,
  };
}

test("marking a batch prepped fills the fridge, queues each bound input and leaves the week revision", async (context) => {
  const { database, batchId, prep, containers, requests, revision, setNow } =
    await withBatch(context);
  setNow("2026-01-04T12:00:00.000Z");
  const weekRevision = revision();

  const prepped = await prep();
  assert.equal(prepped.status, 201);
  assert.deepEqual(
    containers().map((row) => [row.state, row.spoil_by, row.revision]),
    Array(4).fill(["fridge", "2026-01-08", 2]),
  );
  const stored = database
    .prepare(
      "SELECT servings FROM prep_batch_inputs WHERE batch_id = ? ORDER BY position",
    )
    .pluck()
    .all(batchId) as number[];
  assert.deepEqual(
    requests().map((row) => [row.client_id, row.state, row.quantity]),
    stored.map((servings, position) => [
      `prep-batch:${batchId}:${position}`,
      "pending",
      servings * 0.5,
    ]),
  );
  assert.equal(revision(), weekRevision);
});
