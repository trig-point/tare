import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  assertionHeader,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json, pantryHarness } from "./support/pantry-fake.ts";
import { buyBatch, prepare, setup } from "./support/prep-batch.ts";

/** A planned 4-container batch whose rice and chicken inputs are both bound in the pantry. */
async function withBatch(
  context: TestContext,
  mode: "access" | "fallback" = "fallback",
) {
  const harness = await pantryHarness(context, undefined, mode);
  const users = await setup(context, mode, harness);
  harness.bind("food", users.rice, 7);
  harness.bind("source_food", users.chicken, 9);
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  const batchId = planned.body.batch.id as number;
  const containerIds = planned.body.batch.container_ids as number[];
  await buyBatch(users.admin, batchId);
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

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

test("a retried mutation id returns the stored receipt whatever changed since", async (context) => {
  const {
    admin,
    database,
    batchId,
    prep,
    containers,
    requests,
    revision,
    setNow,
  } = await withBatch(context);
  const food_id = database
    .prepare("SELECT food_id FROM prep_batches WHERE id = ?")
    .pluck()
    .get(batchId);
  const placed = await json(admin, "/api/plan/slot", {
    food_id,
    position: 0,
    day: "2026-01-04",
    week_revision: revision(),
  });
  assert.equal(placed.status, 201);
  setNow("2026-01-05T12:00:00.000Z");
  const mutation_id = crypto.randomUUID();
  const first = await prep({ mutation_id });
  assert.equal(first.status, 201);
  assert.equal(first.body.released.length, 1);
  const written = requests();
  setNow("2026-01-06T12:00:00.000Z");

  assert.equal(
    (await json(admin, "/api/plan/settings", { keep_days: 2 })).status,
    200,
  );
  const [container] = containers();
  const discarded = await json(admin, "/api/prep/containers/discard", {
    mutation_id: crypto.randomUUID(),
    container_id: first.body.containers[0].container_id,
    revision: container?.revision,
  });
  assert.equal(discarded.status, 200);
  // The rice binding stays, so a replay that requeues bound inputs would collide with its request.
  database
    .prepare("DELETE FROM pantry_bindings WHERE reference_kind = 'source_food'")
    .run();
  database.prepare("UPDATE pantry_requests SET state = 'cancelled'").run();

  const replay = await prep({ mutation_id });
  assert.equal(replay.status, 200);
  assert.deepEqual(
    [replay.body.prep_day, replay.body.spoil_by, replay.body.released],
    [first.body.prep_day, first.body.spoil_by, first.body.released],
  );
  assert.deepEqual(
    [replay.body.created, replay.body.containers[0].state],
    [false, "discarded"],
  );
  assert.deepEqual(
    replay.body.consumed.map((row: { state: string }) => row.state),
    ["cancelled", "cancelled"],
  );
  assert.equal(requests().length, written.length);

  const other = await prep({ mutation_id, batch_id: batchId + 1 });
  assert.deepEqual(other, refused(409, "mutation_conflict"));
});

test("an unbound input is reported as not consumed and the batch is still prepped", async (context) => {
  const { database, prep, containers, requests, batchId } =
    await withBatch(context);
  database
    .prepare("DELETE FROM pantry_bindings WHERE reference_kind = 'source_food'")
    .run();
  const prepped = await prep();
  assert.equal(prepped.status, 201);
  const name = database
    .prepare(
      "SELECT food_name FROM prep_batch_inputs WHERE batch_id = ? AND position = 0",
    )
    .pluck()
    .get(batchId);
  assert.deepEqual(prepped.body.not_consumed, [
    { position: 0, food_name: name, reason: "no_binding" },
  ]);
  assert.deepEqual(
    prepped.body.consumed.map((row: { position: number }) => row.position),
    [1],
  );
  assert.equal(requests().length, 1);
  assert.ok(containers().every((row) => row.state === "fridge"));
});

test("items placed before the prep day or after spoil-by are released and the rest stay", async (context) => {
  const { admin, database, containers, prep, revision, setNow, ...batch } =
    await withBatch(context);
  const food_id = database
    .prepare("SELECT food_id FROM prep_batches WHERE id = ?")
    .pluck()
    .get(batch.batchId);
  const days = ["2026-01-04", "2026-01-05", "2026-01-07", "2026-01-08"];
  const items: number[] = [];
  for (const day of days) {
    const placed = await json(admin, "/api/plan/slot", {
      food_id,
      position: 0,
      day,
      week_revision: revision(),
    });
    assert.equal(placed.status, 201);
    items.push(placed.body.item.id);
  }
  assert.equal(
    (await json(admin, "/api/plan/settings", { keep_days: 2 })).status,
    200,
  );
  const before = containers().map((row) => row.revision);
  const weekRevision = revision();
  // Prepping on the 5th with a 2-day keep covers the 5th through the 7th.
  setNow("2026-01-05T12:00:00.000Z");

  const prepped = await prep();
  assert.equal(prepped.status, 201);
  assert.deepEqual(prepped.body.released, [
    { container_id: batch.containerIds[0], planned_item_id: items[0] },
    { container_id: batch.containerIds[3], planned_item_id: items[3] },
  ]);
  assert.deepEqual(
    containers().map((row) => [row.spoil_by, row.planned_item_id]),
    [
      ["2026-01-07", null],
      ["2026-01-07", items[1]],
      ["2026-01-07", items[2]],
      ["2026-01-07", null],
    ],
  );
  const itemStates = items.map((id) =>
    database
      .prepare("SELECT state FROM planned_items WHERE id = ?")
      .pluck()
      .get(id),
  );
  assert.deepEqual(itemStates, ["skipped", "planned", "planned", "skipped"]);
  assert.deepEqual(
    containers().map((row) => row.revision),
    before.map((revisionBefore) => revisionBefore + 1),
  );
  assert.equal(revision(), weekRevision);
});

test("frozen, eaten and discarded containers keep their state and revision", async (context) => {
  const { database, batchId, containerIds, containers, prep, requests } =
    await withBatch(context);
  const set = database.prepare(
    "UPDATE prep_containers SET state = ?, spoil_by = ? WHERE id = ?",
  );
  set.run("frozen", null, containerIds[1]);
  set.run("eaten", "2026-01-08", containerIds[2]);
  set.run("discarded", null, containerIds[3]);
  const before = containers();

  const prepped = await prep();
  assert.equal(prepped.status, 201);
  assert.deepEqual(
    containers().map((row) => [row.state, row.revision]),
    [["fridge", 2], ...before.slice(1).map((row) => [row.state, row.revision])],
  );
  assert.deepEqual(
    prepped.body.containers.map((row: { number: number }) => row.number),
    [1, 2, 3, 4],
  );
  // Only one container was planned_prep, yet every input is queued in full.
  const stored = database
    .prepare(
      "SELECT servings FROM prep_batch_inputs WHERE batch_id = ? ORDER BY position",
    )
    .pluck()
    .all(batchId) as number[];
  assert.deepEqual(
    requests().map((row) => row.quantity),
    stored.map((servings) => servings * 0.5),
  );
});

test("a refused prep writes nothing", async (context) => {
  const { database, batch, batchId, prep, setNow, ...rest } =
    await withBatch(context);
  const second = await batch({ week_revision: rest.revision() });
  assert.equal(second.status, 201);
  const secondId = second.body.batch.id as number;
  const snapshot = () =>
    JSON.stringify(
      [
        "prep_batch_preps",
        "pantry_requests",
        "prep_input_outcomes",
        "prep_containers",
        "planned_items",
        "plan_weeks",
      ].map((table) => database.prepare(`SELECT * FROM ${table}`).all()),
    );
  const before = snapshot();
  setNow("2026-01-04T12:00:00.000Z");
  const mutation_id = crypto.randomUUID();
  assert.equal((await prep({ batch_id: batchId, mutation_id })).status, 201);
  const prepped = snapshot();

  assert.deepEqual(
    await prep({ batch_id: batchId }),
    refused(409, "batch_already_prepped"),
  );
  assert.deepEqual(
    await prep({ batch_id: 9999 }),
    refused(404, "batch_not_found"),
  );
  assert.deepEqual(
    await prep({ batch_id: secondId, mutation_id }),
    refused(409, "mutation_conflict"),
  );
  assert.equal(snapshot(), prepped);

  database
    .prepare(
      "UPDATE prep_containers SET state = 'discarded' WHERE batch_id = ?",
    )
    .run(secondId);
  const none = snapshot();
  assert.deepEqual(
    await prep({ batch_id: secondId }),
    refused(409, "no_containers_to_prep"),
  );
  database
    .prepare(
      "UPDATE prep_containers SET state = 'planned_prep' WHERE batch_id = ?",
    )
    .run(secondId);
  setNow("2026-01-11T12:00:00.000Z");
  assert.deepEqual(
    await prep({ batch_id: secondId }),
    refused(409, "week_closed"),
  );
  assert.notEqual(before, prepped);
  assert.equal(snapshot(), none.replace(/"discarded"/g, '"planned_prep"'));
});

test("a second person preps their own batch and cannot prep the owner's", async (context) => {
  const users = await withBatch(context);
  const member = await prepare(users, users.member, users.chicken);
  const planned = await member.batch();
  assert.equal(planned.status, 201);

  await buyBatch(users.member, planned.body.batch.id);
  const own = await users.prep(
    { batch_id: planned.body.batch.id },
    users.member,
  );
  assert.equal(own.status, 201);
  assert.ok(
    own.body.containers.every(
      (row: { state: string }) => row.state === "fridge",
    ),
  );
  assert.deepEqual(
    own.body.not_consumed.map((row: { reason: string }) => row.reason),
    ["not_owner", "not_owner"],
  );
  assert.deepEqual(own.body.consumed, []);

  assert.deepEqual(
    await users.prep({ batch_id: users.batchId }, users.member),
    refused(404, "batch_not_found"),
  );
  assert.ok(users.containers().every((row) => row.state === "planned_prep"));
  assert.equal(users.requests().length, 0);
});

test("eating a prepped container creates no second request", async (context) => {
  const {
    admin,
    bind,
    database,
    containerIds,
    prep,
    requests,
    revision,
    setNow,
  } = await withBatch(context);
  setNow("2026-01-04T12:00:00.000Z");
  const prepped = await prep();
  assert.equal(prepped.status, 201);
  const food_id = database
    .prepare("SELECT food_id FROM prep_batches")
    .pluck()
    .get() as number;
  const placed = await json(admin, "/api/plan/slot", {
    food_id,
    position: 0,
    day: "2026-01-04",
    week_revision: revision(),
  });
  assert.equal(placed.status, 201);
  // The product cannot bind a container food, so it is bound here to give a leak a request to create.
  bind("food", food_id, 7);
  const before = requests();

  const ate = await json(admin, "/api/plan/items/action", {
    item_id: placed.body.item.id,
    revision: placed.body.item.revision,
    action: "ate",
    mutation_id: crypto.randomUUID(),
  });
  assert.equal(ate.status, 200);
  assert.equal(
    database
      .prepare("SELECT state FROM prep_containers WHERE id = ?")
      .pluck()
      .get(containerIds[0]),
    "eaten",
  );
  assert.deepEqual(requests(), before);
});

test("the egress guard withholds a prepped response that carries the pantry key over HTTP and MCP", async (context) => {
  const users = await withBatch(context, "access");
  const mutation_id = crypto.randomUUID();
  users.egress.apiKey = "Example rice";

  const http = await users.prep({ mutation_id });
  assert.deepEqual(http, refused(503, "pantry_response_withheld"));
  await mcpSession(context, users, users.admin.user.id);
  const headers = {
    ...assertionHeader(
      await signAccessToken({ sub: "", common_name: "example-agent" }),
    ),
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  const send = (method: string, params: unknown, session?: string | null) =>
    users.app.request("/mcp", {
      method: "POST",
      headers: {
        ...headers,
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const initialized = await send("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "synthetic", version: "1" },
  });
  const session = initialized.headers.get("mcp-session-id");
  assert.ok(session);
  const mcp = await send(
    "tools/call",
    {
      name: "mark_batch_prepped",
      arguments: { mutation_id, batch_id: users.batchId },
    },
    session,
  );
  assert.equal(mcp.status, 200);
  assert.equal(await mcp.text(), "");

  users.egress.apiKey = "invented-secret";
  const control = await users.prep({ mutation_id });
  assert.deepEqual([control.status, control.body.created], [200, false]);
  const clean = await send(
    "tools/call",
    {
      name: "mark_batch_prepped",
      arguments: { mutation_id, batch_id: users.batchId },
    },
    session,
  );
  const reply = JSON.parse((await clean.text()).split("data: ").at(-1) ?? "");
  assert.equal(reply.result.structuredContent.created, false);
});
