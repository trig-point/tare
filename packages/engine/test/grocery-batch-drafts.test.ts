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
  currentNonce,
  insertGroceryRequest,
  readGrocery,
} from "../src/grocery/store.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { createPantryService } from "../src/pantry/service.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy } from "./support/pantry-fake.ts";

const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
const now = clock.now().getTime();
const stale = { code: "grocery_batch_changed" };
const busy = { code: "grocery_batch_busy", status: 409 };
const connectionChanged = { code: "grocery_connection_changed" };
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
      unsafeText: () => false,
      ...options,
    }).batch;
  const end = (
    action: Parameters<typeof endGroceryBatch>[1]["action"],
    batch = read(),
    overrides: Partial<ReturnType<typeof version> & { userId: number }> = {},
  ) => {
    assert.ok(batch);
    return endGroceryBatch(database, {
      ...owner,
      ...version(batch),
      action,
      clock,
      executeInFlight,
      ...overrides,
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
      { code: "grocery_field_sticky", issues: ["name"] },
    );
    assert.deepEqual(read(), batch);
  }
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
  const cleared = draft({
    ...version(confirmed),
    line: 1,
    lineRevision: line.revision,
    fields: { grocy_product_id: null },
  });
  const next = { ...edit, ...version(cleared), lineRevision: 5 };
  assert.equal(cleared.lines[0]?.draft.grocy_product_id, null);
  assert.equal(cleared.lines[0]?.provenance.grocy_product_id, "browser");
  assert.throws(
    () =>
      draft({ ...next, writer: "wrapper", fields: { grocy_product_id: 7 } }),
    { code: "grocery_field_sticky", issues: ["grocy_product_id"] },
  );
  const resized = draft({
    ...next,
    fields: { barcode: { code: "01234565", amount: 2 } },
  });
  assert.equal(resized.lines[0]?.barcode_format, "upc_e");
  const retyped = draft({
    ...next,
    ...version(resized),
    lineRevision: 6,
    fields: { barcode: { code: "4006381333931", amount: 1 } },
  });
  assert.equal(retyped.lines[0]?.draft.barcode_format, null);
});

test("locked lines and stale or foreign end requests are refused", (context) => {
  const { database, draft, end, addUser, read } = setup(context);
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
  assert.throws(() => end("cancel", batch, { batchRevision: 99 }), stale);
  assert.throws(
    () => end("cancel", batch, { userId: addUser("example-member") }),
    {
      code: "grocery_not_found",
    },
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
  database
    .prepare(
      "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, ?, ?)",
    )
    .run(userId, mutationId, batchId, number);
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
  return { read, requestId: request.id };
}

test("cancel marks a line with purchase evidence finished", (context) => {
  const fixture = setup(context);
  const { database, draft, end, lease } = fixture;
  const batch = draft();
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
  );
  const { requestId } = addRequest(fixture, batch.id, 1, lease(batch.id));
  database
    .prepare(
      "UPDATE grocery_steps SET state = 'confirmed', transaction_id = '123', product_id = 7, stock_log_max = 0 WHERE request_id = ?",
    )
    .run(requestId);
  database
    .prepare("UPDATE grocery_requests SET state = 'abandoned' WHERE id = ?")
    .run(requestId);
  database.exec("UPDATE grocery_batch_lines SET state = 'ready'");
  assert.throws(() => end("discard", batch), { code: "grocery_batch_kept" });
  end("cancel", batch);
  const states = database.prepare("SELECT state FROM grocery_batch_lines");
  assert.deepEqual(states.pluck().all(), ["finished"]);
});

test("close rolls back while sending, then recovery permits reset and keeps purchase evidence", (context) => {
  const fixture = setup(context);
  const { database, draft, end, read, owner, pantry } = fixture;
  const { id: batchId } = draft(version(draft()));
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'",
  );
  const fence = fixture.lease(batchId);
  const purchased = addRequest(fixture, batchId, 1, fence);
  database.exec("UPDATE grocery_batch_request_ids SET retired = 1");
  database.exec("UPDATE grocery_requests SET state = 'binding_pending'");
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
  assert.equal(renewGroceryBatchLease(database, fence, now), false);
  replace();
  assert.equal(readConnection(database)?.generation, 2);
  for (const request of [purchased, sending]) {
    assert.equal(request.read()?.request.state, "abandoned");
  }
  assert.deepEqual(purchased.read()?.steps[0], step);
  assert.equal(sending.read()?.steps[0]?.state, "abandoned");
  const states = database.prepare(
    "SELECT state FROM grocery_batch_lines ORDER BY number",
  );
  assert.deepEqual(states.pluck().all(), ["finished", "cancelled"]);
});
