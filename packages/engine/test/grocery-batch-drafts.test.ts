import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { openDatabase, writeTransaction } from "../src/db.ts";
import { ownedFoodValues } from "../src/foods/create.ts";
import {
  acquireGroceryBatchLease,
  renewGroceryBatchLease,
} from "../src/grocery/batch-lease.ts";
import {
  endGroceryBatch,
  readGroceryBatch,
  upsertBatchLine,
} from "../src/grocery/batch-store.ts";
import {
  abandonGrocery,
  currentNonce,
  insertGroceryRequest,
  readGrocery,
} from "../src/grocery/store.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { createPantryService } from "../src/pantry/service.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy } from "./support/pantry-fake.ts";

const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
const now = clock.now().getTime();
const unsafeText = configuredEgressPredicate({
  grocy,
  orderModel: null,
  vision: null,
  usdaApiKey: undefined,
});
const stale = { code: "grocery_batch_changed" };
const busy = { code: "grocery_batch_busy", status: 409 };
const invalid = { code: "invalid_request" };
const connectionChanged = { code: "grocery_connection_changed" };
const reserved = { code: "grocery_batch_reserved" };
const version = ({ id, revision }: { id: number; revision: number }) => ({
  batchId: id,
  batchRevision: revision,
});

function setup(context: TestContext) {
  const { database, close } = openDatabase(":memory:");
  context.after(close);
  const user = database.prepare(
    "INSERT INTO users (username, timezone, is_admin, created_at) VALUES (?, 'UTC', 0, ?)",
  );
  const addUser = (name: string) =>
    Number(user.run(name, clock.now().toISOString()).lastInsertRowid);
  const userId = addUser(grocy.username);
  const owner = { userId, config: grocy };
  let executing = false;
  const executeInFlight = () => executing;
  const pantry = createPantryService({
    database,
    config: grocy,
    ownerId: userId,
    clock,
    groceryInFlight: executeInFlight,
  });
  const read = () => readGroceryBatch(database, owner).batch;
  const draft = (
    options: Partial<Parameters<typeof upsertBatchLine>[1]> = {},
  ) =>
    upsertBatchLine(database, {
      ...owner,
      batchId: null,
      batchRevision: null,
      line: null,
      lineRevision: null,
      writer: "browser",
      fields: {},
      unsafeText,
      ...options,
    }).batch;
  const end = (
    action: Parameters<typeof endGroceryBatch>[1]["action"],
    batch = read(),
  ) => {
    assert.ok(batch);
    return endGroceryBatch(database, {
      ...owner,
      ...version(batch),
      action,
      clock,
      executeInFlight,
    });
  };
  const lease = (batchId: number) => {
    const fence = acquireGroceryBatchLease(database, userId, batchId, now);
    assert.ok(fence);
    return fence;
  };
  return {
    database,
    read,
    draft,
    end,
    owner,
    addUser,
    lease,
    pantry,
    execute: () => {
      executing = true;
    },
  };
}

test("draft provenance, atomic sticky refusal and optimistic revisions", (context) => {
  const { draft, read } = setup(context);
  assert.equal(read(), null);
  const batch = draft({ fields: { name: "Example oats", kcal: 0 } });
  const edit = { ...version(batch), line: 1, lineRevision: 1 };
  for (const name of ["Changed oats", "Example oats", null]) {
    assert.throws(
      () => draft({ ...edit, writer: "model", fields: { name, amount: 2 } }),
      {
        code: "grocery_field_sticky",
        issues: ["name"],
      },
    );
    assert.deepEqual(read(), batch);
  }
  for (const options of [
    { writer: "wrapper", fields: { amount: 1 } },
    { writer: "model", fields: { food_id: 1 } },
    { fields: { unknown: true } },
    { fields: { name: undefined } },
    { fields: { amount: -1 } },
    { fields: { barcode_format: "upc_a" } },
  ] as const)
    assert.throws(() => draft({ ...edit, ...options }), invalid);
  for (const text of ["invented-secret", grocy.url])
    assert.throws(() => draft({ ...edit, fields: { name: text } }), {
      code: "grocery_text_refused",
    });
  assert.throws(
    () =>
      draft({
        ...edit,
        unsafeText: (text) => text === "ABC123",
        fields: { barcode: { code: "ABC123", amount: 1 } },
      }),
    { code: "grocery_text_refused" },
  );
  assert.throws(() => draft({ ...edit, batchId: batch.id + 1 }), stale);
  assert.throws(() => draft({ ...edit, batchRevision: 0 }), stale);
  assert.throws(() => draft({ ...edit, lineRevision: 0 }), stale);
  assert.throws(() => draft({ ...edit, line: 2, lineRevision: null }), stale);
  assert.deepEqual(read(), batch);
  const suggested = draft({ ...edit, writer: "model", fields: { amount: 2 } });
  const verified = draft({
    ...edit,
    batchRevision: suggested.revision,
    lineRevision: 2,
    writer: "wrapper",
    fields: { grocy_product_id: 7 },
  });
  const confirmed = draft({
    ...edit,
    batchRevision: verified.revision,
    lineRevision: 3,
    fields: {
      amount: 3,
      barcode: { code: "01234565", amount: 1 },
      barcode_format: "upc_e",
    },
  });
  const [line] = confirmed.lines;
  assert.ok(line);
  assert.equal(line.barcode_format, "upc_e");
  assert.deepEqual(line.provenance, {
    name: "browser",
    kcal: "browser",
    amount: "browser",
    grocy_product_id: "wrapper_match",
    barcode: "browser",
    barcode_format: "browser",
  });
  assert.deepEqual(
    Object.keys(line.draft).sort(),
    Object.keys(line.provenance).sort(),
  );
  const rematched = draft({
    ...edit,
    batchRevision: confirmed.revision,
    lineRevision: 4,
    writer: "wrapper",
    fields: { grocy_product_id: 8 },
  });
  const cleared = draft({
    ...edit,
    batchRevision: rematched.revision,
    lineRevision: 5,
    fields: { grocy_product_id: null },
  });
  const next = { ...edit, ...version(cleared), lineRevision: 6 };
  assert.equal(rematched.lines[0]?.draft.grocy_product_id, 8);
  assert.equal(cleared.lines[0]?.draft.grocy_product_id, null);
  assert.equal(cleared.lines[0]?.provenance.grocy_product_id, "browser");
  assert.throws(
    () =>
      draft({ ...next, writer: "wrapper", fields: { grocy_product_id: 8 } }),
    { code: "grocery_field_sticky", issues: ["grocy_product_id"] },
  );
  assert.throws(
    () => draft({ ...next, fields: { grocy_product_id: 9 } }),
    invalid,
  );
  const rewrite = (previous: typeof cleared, fields: object) => {
    const [stored] = previous.lines;
    assert.ok(stored);
    return draft({
      ...edit,
      ...version(previous),
      lineRevision: stored.revision,
      fields,
    }).lines[0];
  };
  const code = { code: "01234565", amount: 1 };
  assert.equal(
    rewrite(cleared, { barcode: { ...code, amount: 2 } })?.barcode_format,
    "upc_e",
  );
  const retyped = draft({
    ...next,
    batchRevision: read()?.revision ?? 0,
    lineRevision: read()?.lines[0]?.revision ?? 0,
    fields: { barcode: { code: "4006381333931", amount: 1 } },
  });
  assert.equal(retyped.lines[0]?.barcode_format, null);
  assert.equal(retyped.lines[0]?.draft.barcode_format, null);
});

test("locked lines and stale or foreign end requests are refused", (context) => {
  const { database, draft, owner, addUser, read } = setup(context);
  const batch = draft();
  const [line] = batch.lines;
  assert.ok(line);
  database.exec("UPDATE grocery_batch_lines SET state = 'ready'");
  const before = read();
  assert.throws(
    () =>
      draft({
        ...version(batch),
        line: 1,
        lineRevision: line.revision,
        fields: { amount: 1 },
      }),
    { code: "grocery_line_locked" },
  );
  const request = {
    ...owner,
    ...version(batch),
    action: "cancel" as const,
    clock,
    executeInFlight: () => false,
  };
  assert.throws(
    () => endGroceryBatch(database, { ...request, batchRevision: 99 }),
    stale,
  );
  assert.throws(
    () =>
      endGroceryBatch(database, {
        ...request,
        userId: addUser("example-member"),
      }),
    { code: "grocery_not_found" },
  );
  assert.deepEqual(read(), before);
});

test("SQLite rejects a second active batch and the store caps lines at 40", (context) => {
  const { draft, read, end } = setup(context);
  let batch = draft();
  assert.throws(() => draft(), stale);
  while (batch.lines.length < 40) batch = draft(version(batch));
  assert.deepEqual(
    batch.lines.map(({ number }) => number),
    Array.from({ length: 40 }, (_, index) => index + 1),
  );
  assert.throws(() => draft(version(batch)), { code: "grocery_batch_full" });
  assert.deepEqual(read(), batch);
  end("discard");
  const next = draft();
  assert.notEqual(next.id, batch.id);
  const replay = {
    ...version(next),
    batchId: batch.id,
    line: 1,
    lineRevision: 1,
  };
  assert.throws(() => draft(replay), stale);
});

test("batch writes require the configured owner and a current connection", (context) => {
  const { database, owner, addUser, draft, read, end, pantry } = setup(context);
  const member = addUser("example-member");
  assert.throws(() => draft({ userId: member }), { code: "grocery_not_found" });
  assert.throws(
    () => readGroceryBatch(database, { ...owner, userId: member }),
    { code: "grocery_not_found" },
  );
  const batch = draft();
  pantry.reset(owner.userId, true);
  assert.throws(() => draft(version(batch)), connectionChanged);
  assert.equal(read()?.connection, "changed");
  end("close");
  const next = draft();
  database.prepare("INSERT INTO pantry_backup_marker (id) VALUES (1)").run();
  recoverRequests(database, clock);
  assert.throws(() => draft(version(next)), connectionChanged);
  assert.equal(read()?.connection, "changed");
  end("close");
  database.prepare("UPDATE pantry_connection SET reset_required = 1").run();
  assert.throws(() => draft(), { code: "pantry_reset_required" });
});

for (const action of ["discard", "cancel", "close"] as const)
  test(`${action} releases the lease and preserves any newer lease on replay`, (context) => {
    const fixture = setup(context);
    const { database, draft, end, lease } = fixture;
    const batch = draft();
    const fence = lease(batch.id);
    if (action === "cancel") {
      database.exec(
        "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
      );
      const { requestId } = addRequest(fixture, batch.id, 1, fence);
      const abandon = database.prepare(
        "UPDATE grocery_requests SET state = 'abandoned' WHERE id = ?",
      );
      abandon.run(requestId);
      database.exec("UPDATE grocery_batch_lines SET state = 'finished'");
      assert.throws(() => end("discard"), { code: "grocery_batch_kept" });
    } else
      database.prepare("UPDATE grocery_batch_lines SET state = 'ready'").run();
    const result = end(action, batch);
    const lineCount = database
      .prepare("SELECT count(*) FROM grocery_batch_lines WHERE batch_id = ?")
      .pluck();
    if (action === "discard") assert.equal(lineCount.get(batch.id), 0);
    assert.equal(renewGroceryBatchLease(database, fence, now), false);
    assert.equal(
      database.prepare("SELECT token FROM grocery_batch_leases").get(),
      undefined,
    );
    const next = lease(draft().id);
    if (action === "close") assert.deepEqual(end(action, batch), result);
    assert.equal(renewGroceryBatchLease(database, next, now), true);
  });

test("ending a batch keeps a lease row that belongs to another batch", (context) => {
  const { database, draft, end, owner } = setup(context);
  const old = draft();
  end("close", old);
  database
    .prepare(
      "INSERT INTO grocery_batch_leases (user_id, batch_id, token, expires_at) VALUES (?, ?, 'example-token', ?)",
    )
    .run(owner.userId, old.id, now + 1);
  end("cancel", draft());
  const leased = database
    .prepare("SELECT batch_id FROM grocery_batch_leases")
    .pluck();
  assert.equal(leased.get(), old.id);
});

test("the execute mutex blocks all three end paths even without a request row", (context) => {
  const { draft, execute, read, end } = setup(context);
  const batch = draft();
  execute();
  for (const action of ["discard", "cancel", "close"] as const)
    assert.throws(() => end(action), busy);
  assert.deepEqual(read(), batch);
});

type Fixture = ReturnType<typeof setup>;

function addRequest(
  fixture: Fixture,
  batchId: number,
  number: number,
  fence: ReturnType<Fixture["lease"]>,
) {
  const { database, owner } = fixture;
  const mutationId = randomUUID();
  const userId = owner.userId;
  const existing = database.prepare(
    "SELECT 1 FROM grocery_batch_request_ids WHERE user_id = ? AND mutation_id = ?",
  );
  const insert = database.prepare(
    "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, ?, ?)",
  );
  const reserve = () => insert.run(userId, mutationId, batchId, number);
  assert.equal(existing.get(userId, mutationId), undefined);
  reserve();
  assert.throws(reserve, /grocery batch request id is kept/);
  const { request } = writeTransaction(database, (scope) =>
    insertGroceryRequest(
      scope,
      {
        userId,
        ownerId: userId,
        mutationId,
        fence,
        plan: "{}",
        steps: ["stock_add"],
        generation: 1,
        restoreNonce: currentNonce(database),
        food: {
          values: ownedFoodValues({
            name: "Example grains",
            serving_size: 50,
            serving_unit: "g",
            kcal: 170,
            provenance: "estimated",
          }),
        },
      },
      clock,
    ),
  );
  const read = () => readGrocery(database, userId, mutationId);
  return { read, mutationId, requestId: request.id };
}

test("cancel marks a line with purchase evidence finished", (context) => {
  const fixture = setup(context);
  const { database, draft, end, lease } = fixture;
  const batch = draft();
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
  );
  const { requestId } = addRequest(fixture, batch.id, 1, lease(batch.id));
  database.exec("UPDATE grocery_batch_lines SET state = 'ready'");
  database
    .prepare(
      "UPDATE grocery_steps SET state = 'confirmed', transaction_id = '123', product_id = 7, stock_log_max = 0 WHERE request_id = ?",
    )
    .run(requestId);
  database
    .prepare("UPDATE grocery_requests SET state = 'abandoned' WHERE id = ?")
    .run(requestId);
  end("cancel", batch);
  const states = database.prepare("SELECT state FROM grocery_batch_lines");
  assert.deepEqual(states.pluck().all(), ["finished"]);
});

test("close rolls back while sending, then recovery permits reset and keeps purchase evidence", (context) => {
  const fixture = setup(context);
  const { database, draft, end, read, owner, pantry } = fixture;
  const { id: batchId } = draft(version(draft()));
  const checkBusy = () => {
    for (const action of ["discard", "cancel"] as const)
      assert.throws(() => end(action), busy);
  };
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
  );
  checkBusy();
  const fence = fixture.lease(batchId);
  const purchased = addRequest(fixture, batchId, 1, fence);
  database
    .prepare(
      "UPDATE grocery_batch_request_ids SET retired = 1 WHERE mutation_id = ?",
    )
    .run(purchased.mutationId);
  const lineState = database.prepare(
    "UPDATE grocery_batch_lines SET state = ? WHERE number = ?",
  );
  lineState.run("ready", 1);
  lineState.run("ready", 2);
  checkBusy();
  database
    .prepare(
      "UPDATE grocery_requests SET state = 'binding_pending' WHERE id = ?",
    )
    .run(purchased.requestId);
  checkBusy();
  lineState.run("executing", 2);
  const sending = addRequest(fixture, batchId, 2, fence);
  database
    .prepare(
      "UPDATE grocery_steps SET state = 'adopted', transaction_id = '123' WHERE request_id = ?",
    )
    .run(purchased.requestId);
  database
    .prepare(
      "UPDATE grocery_steps SET state = 'sending', claim_token = ?, product_id = 7, stock_log_max = 0 WHERE request_id = ?",
    )
    .run(randomUUID(), sending.requestId);
  const step = purchased.read()?.steps[0];
  const abandon = ({ requestId, mutationId }: typeof sending) =>
    abandonGrocery(
      database,
      { ...owner, ownerId: owner.userId, requestId, mutationId },
      clock,
    );
  assert.throws(() => abandon(sending), reserved);
  const replace = () => pantry.reset(owner.userId, true);
  assert.throws(replace, { code: "pantry_requests_unresolved" });
  const before = read();
  assert.throws(() => end("close"), busy);
  assert.deepEqual(read(), before);
  assert.equal(purchased.read()?.request.state, "binding_pending");
  assert.equal(sending.read()?.steps[0]?.state, "sending");
  assert.equal(renewGroceryBatchLease(database, fence, now), true);

  recoverRequests(database, clock);
  assert.equal(sending.read()?.steps[0]?.state, "uncertain");
  assert.deepEqual(end("close"), { batch_id: batchId, state: "closed" });
  replace();
  assert.equal(readConnection(database)?.generation, 2);
  for (const request of [purchased, sending]) {
    assert.equal(request.read()?.request.state, "abandoned");
    assert.throws(() => abandon(request), reserved);
  }
  assert.deepEqual(purchased.read()?.steps[0], step);
  assert.equal(sending.read()?.steps[0]?.state, "abandoned");
  const states = database.prepare(
    "SELECT state FROM grocery_batch_lines ORDER BY number",
  );
  assert.deepEqual(states.pluck().all(), ["finished", "cancelled"]);
});
