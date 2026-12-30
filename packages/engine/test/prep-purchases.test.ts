import assert from "node:assert/strict";
import {
  assertionHeader,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json, pantryHarness } from "./support/pantry-fake.ts";
import { setup } from "./support/prep-batch.ts";

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

async function plannedBatch(
  context: Parameters<typeof setup>[0],
  mode: "access" | "fallback" = "fallback",
  harness?: Parameters<typeof setup>[2],
) {
  const users = await setup(context, mode, harness);
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  const batchId = planned.body.batch.id as number;
  const act = (action: string, body: object, person = users.admin) =>
    json(person, `/api/plan/batch/${action}`, {
      mutation_id: crypto.randomUUID(),
      ...body,
    });
  return { ...users, batchId, act };
}

test("cooking before buying writes nothing, even with bound pantry inputs", async (context) => {
  const harness = await pantryHarness(context, undefined, "fallback");
  const { admin, act, batchId, database, revision, rice } = await plannedBatch(
    context,
    "fallback",
    harness,
  );
  harness.bind("food", rice, 7);
  const food_id = database
    .prepare("SELECT food_id FROM prep_batches")
    .pluck()
    .get();
  assert.equal(
    (
      await json(admin, "/api/plan/slot", {
        food_id,
        position: 0,
        day: "2026-01-04",
        week_revision: revision(),
      })
    ).status,
    201,
  );
  const snapshot = () =>
    [
      "prep_batch_preps",
      "prep_containers",
      "planned_items",
      "pantry_requests",
      "prep_input_outcomes",
    ].map((table) => database.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  assert.deepEqual(
    await act("prepped", { batch_id: batchId }),
    refused(409, "batch_not_bought"),
  );
  assert.deepEqual(snapshot(), before);
});

test("an open draft batch can be bought, undone, bought again and cooked without an order or pantry", async (context) => {
  const { admin, act, batchId, database, revision } =
    await plannedBatch(context);
  const weekRevision = revision();
  const firstMutation = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  const read = async (path: string) => {
    const reply = await json(admin, `/api/plan/${path}/2026-01-04`);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.week.state, "draft");
    assert.equal(reply.body.week.revision, weekRevision);
    const [batch] = reply.body.batches;
    return { step: batch.step, bought: batch.bought };
  };
  assert.deepEqual(await read("week-context"), {
    step: "planned",
    bought: null,
  });
  const first = await act("bought", firstMutation);
  assert.equal(first.status, 201);
  assert.deepEqual(await act("bought", firstMutation), {
    status: 200,
    body: first.body,
  });
  const undo = { purchase_id: first.body.id, mutation_id: crypto.randomUUID() };
  assert.equal((await act("bought/undo", undo)).status, 200);
  const old = await act("bought", firstMutation);
  assert.equal(old.status, 200);
  assert.ok(old.body.taken_back_at);
  assert.deepEqual(await read("week-view"), { step: "planned", bought: null });
  const second = await act("bought", { batch_id: batchId });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.id, first.body.id);
  assert.equal((await act("bought/undo", undo)).status, 200);
  const bought = { id: second.body.id, source: "person", at: second.body.at };
  for (const path of ["week-view", "week-context"])
    assert.deepEqual(await read(path), { step: "bought", bought });
  assert.deepEqual(
    await act("bought/undo", { ...undo, purchase_id: second.body.id }),
    refused(409, "mutation_conflict"),
  );
  assert.deepEqual(
    await act("bought/undo", { purchase_id: first.body.id }),
    refused(409, "purchase_already_taken_back"),
  );
  const cook = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  assert.equal((await act("prepped", cook)).status, 201);
  assert.deepEqual(await read("week-view"), { step: "cooked", bought });
  assert.deepEqual(
    await act("bought/undo", { purchase_id: second.body.id }),
    refused(409, "batch_already_prepped"),
  );
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "batch_already_prepped"),
  );
  database
    .prepare("DELETE FROM prep_batch_purchases WHERE batch_id = ?")
    .run(batchId);
  assert.deepEqual(await read("week-context"), {
    step: "cooked",
    bought: null,
  });
  assert.equal((await act("prepped", cook)).status, 200);
});

test("confirmation refuses another person's batch, conflicts, closed weeks and empty batches", async (context) => {
  const { act, batchId, database, member, setNow } =
    await plannedBatch(context);
  const body = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  assert.deepEqual(
    await act("bought", body, member),
    refused(404, "batch_not_found"),
  );
  const first = await act("bought", body);
  assert.equal(first.status, 201);
  assert.deepEqual(
    await act("bought/undo", { purchase_id: first.body.id }, member),
    refused(404, "purchase_not_found"),
  );
  assert.deepEqual(
    await act("bought", { ...body, batch_id: batchId + 1 }),
    refused(409, "mutation_conflict"),
  );
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "batch_already_bought"),
  );
  database
    .prepare(
      "UPDATE prep_containers SET state = 'discarded' WHERE batch_id = ?",
    )
    .run(batchId);
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "no_containers_to_prep"),
  );
  setNow("2026-01-11T12:00:00.000Z");
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "week_closed"),
  );
  assert.equal(
    (await act("bought/undo", { purchase_id: first.body.id })).status,
    200,
  );
});

test("an authenticated agent gets person_only and cannot undo", async (context) => {
  const users = await plannedBatch(context, "access");
  const { app, admin, batchId, act } = users;
  const client = await mcpSession(context, users, admin.user.id);
  const args = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  const result = await client.callTool({
    name: "mark_batch_bought",
    arguments: args,
  });
  assert.equal(result.isError, true);
  assert.deepEqual(
    JSON.parse((result.content as { text: string }[])[0]?.text ?? ""),
    refused(403, "person_only").body,
  );

  const assertion = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const agentPost = async (path: string, body: object) => {
    const response = await app.request(path, {
      method: "POST",
      headers: assertion,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(
    await agentPost("/api/plan/batch/bought", args),
    refused(403, "person_only"),
  );
  const first = await act("bought", args);
  assert.equal(first.status, 201);
  assert.deepEqual(
    await agentPost("/api/plan/batch/bought/undo", {
      purchase_id: first.body.id,
      mutation_id: args.mutation_id,
    }),
    refused(403, "forbidden"),
  );
});
