import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  agentOperations,
  agentOperationsFor,
} from "../src/operations/index.ts";
import { isGroceryOperation, isPantryOperation } from "../src/pantry/egress.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { readBatchLease } from "../src/queries/grocery/read-batch-lease.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import {
  assertionHeader,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import {
  batchFixture,
  batchPath,
  endActions,
  newDraft,
  routes,
  version,
} from "./support/grocery-batches.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";

function error(status: number, code: string) {
  return { status, body: { error: { code } } };
}
const changed = error(409, "grocery_batch_changed");
const busy = error(409, "grocery_batch_busy");
const ended = (id: number, state = "closed") => ({
  status: 200,
  body: { batch_id: id, state },
});

for (const mode of ["access", "fallback"] as const) {
  test(`grocery batch routes authorize the owner and skip refresh in ${mode}`, async (context) => {
    const setup = await batchFixture(context, mode);
    assert.deepEqual(await setup.read(), {
      status: 200,
      body: { batch: null },
    });
    for (const [action, suffix, input] of routes) {
      const name = `${action}_grocery_batch`;
      for (const registry of [agentOperations, agentOperationsFor(mode)])
        assert.equal(
          registry.some((operation) => operation.name === name),
          false,
          name,
        );
      assert.deepEqual(
        await json(setup.member, batchPath + suffix, input),
        error(404, "grocery_not_found"),
      );
    }
    for (const action of endActions) {
      const batch = await setup.draft();
      assert.deepEqual(
        await setup.post(action, version(batch)),
        ended(batch.id, action === "discard" ? "discarded" : "closed"),
      );
    }
    assert.equal(setup.refreshAll.mock.callCount(), 0);
    for (const [action] of routes) {
      const name = `${action}_grocery_batch`;
      assert.equal(
        isGroceryOperation(name) && isPantryOperation(name),
        true,
        name,
      );
    }
    assert.equal(
      (await setup.admin.request(batchPath)).headers.get("Cache-Control"),
      "no-store",
    );
    setup.config.grocy = null;
    for (const [, suffix, input] of routes)
      assert.deepEqual(
        await json(setup.admin, batchPath + suffix, input),
        error(503, "pantry_disabled"),
      );
  });

  test(`configured grocery batch routes report unavailable without a service in ${mode}`, async (context) => {
    const setup = await batchFixture(context, mode, false);
    for (const [, suffix, input] of routes)
      assert.deepEqual(
        await json(setup.admin, batchPath + suffix, input),
        error(503, "pantry_unavailable"),
      );
  });
}

test("grocery batch HTTP refuses a mapped Access service credential", async (context) => {
  const setup = await batchFixture(context, "access");
  await mcpSession(context, setup, setup.admin.user.id);
  const headers = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  for (const [, suffix, input] of routes) {
    const response = await setup.app.request(batchPath + suffix, {
      headers,
      method: input ? "POST" : "GET",
      body: input && JSON.stringify(input),
    });
    assert.deepEqual(
      { status: response.status, body: await response.json() },
      error(403, "forbidden"),
    );
  }
});

for (const vendor of ["USDA", "order model"] as const)
  test(`late ${vendor} key withholds batch lines on read and draft while retaining the close revision`, async (context) => {
    const setup = await batchFixture(context, "fallback");
    const key = "invented-late-vendor-key";
    const batch = await setup.draft({ fields: { name: key } });
    if (vendor === "USDA") setup.config.usdaApiKey = key;
    else
      setup.config.orderModel = {
        apiKey: key,
        baseURL: "https://model.example.com",
        model: "example",
      };
    const hidden = {
      id: batch.id,
      revision: 1,
      connection: "current",
      withheld: true,
      lines: [],
    };
    assert.deepEqual(await setup.read(), {
      status: 200,
      body: { batch: hidden },
    });
    const drafted = await setup.draft({
      ...version(batch),
      fields: { name: "Example pears" },
    });
    assert.deepEqual(drafted, { ...hidden, revision: 2 });
    assert.deepEqual(
      await setup.post("close", version(drafted)),
      ended(batch.id),
    );
  });

test("batch metadata collisions suppress an unsafe error body", async (context) => {
  const setup = await batchFixture(context, "fallback");
  await setup.draft();
  setup.config.usdaApiKey = "withheld";
  const response = await setup.admin.request(batchPath);
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "");
});

test("grocery batch draft validates text and preserves browser provenance and store revisions", async (context) => {
  const setup = await batchFixture(context, "fallback");
  for (const name of [grocy.apiKey, grocy.url])
    assert.deepEqual(
      await setup.post("draft", { ...newDraft, fields: { name } }),
      error(400, "grocery_text_refused"),
    );
  assert.deepEqual(
    await setup.post("draft", { fields: {} }),
    error(400, "invalid_request"),
  );
  const batch = await setup.draft({ fields: { name: "Example peas" } });
  assert.equal(batch.revision, 1);
  assert.equal(batch.withheld, false);
  const updated = await setup.draft({
    ...version(batch),
    line: 1,
    line_revision: batch.lines[0].revision,
    fields: { name: "Example lentils" },
  });
  assert.deepEqual(
    [updated.lines[0].draft.name, updated.lines[0].provenance.name],
    ["Example lentils", "browser"],
  );
  assert.deepEqual(
    await setup.post("draft", { ...newDraft, ...version(batch) }),
    changed,
  );
  assert.deepEqual((await setup.read()).body.batch, updated);
  assert.equal(
    (
      await json(setup.admin, "/api/pantry/connection/reset", {
        replaced: true,
      })
    ).status,
    200,
  );
  assert.deepEqual(
    await setup.post("draft", { ...newDraft, ...version(updated) }),
    error(409, "grocery_connection_changed"),
  );
  assert.equal((await setup.read()).body.batch.connection, "changed");
  assert.deepEqual(
    await setup.post("close", version(updated)),
    ended(batch.id),
  );
});

test("grocery batch end routes preserve busy, kept, stale and closed replay outcomes", async (context) => {
  const setup = await batchFixture(context, "access");
  const batch = await setup.draft();
  setup.setInFlight(true);
  for (const action of endActions)
    assert.deepEqual(await setup.post(action, version(batch)), busy);
  setup.setInFlight(false);
  setup.database.exec(
    "UPDATE grocery_batch_lines SET state = 'finished', plan = '{}'",
  );
  assert.deepEqual(
    await setup.post("discard", version(batch)),
    error(409, "grocery_batch_kept"),
  );
  assert.deepEqual(
    await setup.post("cancel", { ...version(batch), batch_revision: 0 }),
    changed,
  );
  assert.deepEqual(await setup.post("close", version(batch)), ended(batch.id));
  assert.deepEqual(await setup.post("close", version(batch)), ended(batch.id));
  for (const action of ["discard", "cancel"])
    assert.deepEqual(await setup.post(action, version(batch)), changed);
});

for (const state of ["open", "binding_pending"] as const)
  test(`close permits a replaced pantry reset with a reserved ${state} request`, async (context) => {
    const setup = await batchFixture(context, "fallback");
    const batch = await setup.draft();
    const { database, admin } = setup;
    database.exec(
      "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
    );
    const request = setup.reserve(setup.lease(batch.id), 1);
    database
      .prepare("UPDATE grocery_requests SET state = ? WHERE id = ?")
      .run(state, request.id);
    database
      .prepare(
        "UPDATE grocery_steps SET state = 'adopted', transaction_id = '123' WHERE request_id = ?",
      )
      .run(request.id);
    const before = request.read()?.steps;
    const abandon = () =>
      json(admin, "/api/pantry/groceries/abandon", {
        request_mutation_id: request.mutationId,
        mutation_id: randomUUID(),
      });
    const reset = () =>
      json(admin, "/api/pantry/connection/reset", { replaced: true });
    for (const action of ["discard", "cancel"])
      assert.deepEqual(await setup.post(action, version(batch)), busy);
    assert.deepEqual(await abandon(), error(409, "grocery_batch_reserved"));
    assert.deepEqual(await reset(), error(409, "pantry_requests_unresolved"));
    const connection = readConnection(database);
    assert.equal(connection?.generation, 1);
    assert.equal(connection.reset_required, 1);
    assert.deepEqual(
      await setup.post("draft", newDraft),
      error(503, "pantry_reset_required"),
    );
    assert.deepEqual(
      await setup.post("close", version(batch)),
      ended(batch.id),
    );
    assert.equal(request.read()?.request.state, "abandoned");
    assert.deepEqual(request.read()?.steps, before);
    assert.deepEqual(await abandon(), error(409, "grocery_batch_reserved"));
    assert.equal((await reset()).status, 200);
    assert.equal(readConnection(database)?.generation, 2);
  });

test("HTTP close rolls back an earlier abandon when a later step is sending", async (context) => {
  const setup = await batchFixture(context, "fallback");
  const batch = await setup.draft(version(await setup.draft()));
  const { database } = setup;
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
  );
  const fence = setup.lease(batch.id);
  const first = setup.reserve(fence, 1);
  const second = setup.reserve(fence, 2);
  database
    .prepare(
      "UPDATE grocery_steps SET state = 'sending', claim_token = ?, product_id = 7, stock_log_max = 0 WHERE request_id = ?",
    )
    .run(randomUUID(), second.id);
  const snapshot = async () => [
    await setup.read(),
    first.read(),
    second.read(),
    readBatchLease(database, { ...fence, now: setup.clock.now().getTime() }),
  ];
  const before = await snapshot();
  assert.deepEqual(before[3], [{ token: fence.token }]);

  assert.deepEqual(await setup.post("close", version(batch)), busy);
  assert.deepEqual(await snapshot(), before);
  recoverRequests(database, setup.clock);
  assert.equal(second.read()?.steps[0]?.state, "uncertain");
  assert.deepEqual(await setup.post("close", version(batch)), ended(batch.id));
});
