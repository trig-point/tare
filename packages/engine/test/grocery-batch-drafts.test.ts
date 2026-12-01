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
const markExecuting =
  "UPDATE grocery_batch_lines SET state = 'executing', plan = '{}'";
type Fixture = ReturnType<typeof setup>;
const lineVersion = (batch: NonNullable<ReturnType<Fixture["read"]>>) => ({
  ...version(batch),
  line: 1,
  lineRevision: batch.lines[0]?.revision,
});
const invalid = { code: "invalid_request" };
const textRefused = { code: "grocery_text_refused" };
const missing = { code: "grocery_not_found" };
const stale = { code: "grocery_batch_changed" };
const busy = { code: "grocery_batch_busy", status: 409 };
const connectionChanged = { code: "grocery_connection_changed" };
const version = ({
  id,
  revision,
}: {
  id: number;
  revision: number | string;
}) => ({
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
  const read = (readerId = userId) =>
    readGroceryBatch(database, { ...owner, userId: readerId }).batch;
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
      unsafeText: (text) => text === "ABC123",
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
  const addRequest = (number: number, fence: ReturnType<typeof lease>) => {
    const mutationId = randomUUID();
    database
      .prepare(
        "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, ?, ?)",
      )
      .run(userId, mutationId, fence.batch_id, number);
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
  };
  return {
    database,
    read,
    draft,
    end,
    owner,
    addUser,
    addRequest,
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
  const edit = lineVersion(batch);
  for (const name of ["Changed oats", "Example oats", null]) {
    assert.throws(
      () => draft({ ...edit, writer: "model", fields: { name, amount: 2 } }),
      { code: "grocery_field_sticky", issues: ["name"] },
    );
    assert.deepEqual(read(), batch);
  }
  for (const options of [
    { writer: "wrapper", fields: { amount: 1 } },
    { writer: "model", fields: { food_id: 1 } },
    { fields: { grocy_product_id: 9 } },
    { fields: { unknown: true } },
    { fields: { name: undefined } },
    { fields: { amount: -1 } },
    { fields: { barcode_format: "upc_a" } },
  ] as const)
    assert.throws(() => draft({ ...edit, ...options }), invalid);
  for (const fields of [
    { name: "ABC123" },
    { barcode: { code: "ABC123", amount: 1 } },
  ])
    assert.throws(() => draft({ ...edit, fields }), textRefused);
  for (const overrides of [
    { batchId: batch.id + 1 },
    { batchRevision: 0 },
    { lineRevision: 0 },
    { line: 2, lineRevision: null },
  ])
    assert.throws(() => draft({ ...edit, ...overrides }), stale);
  assert.deepEqual(read(), batch);
  const suggested = draft({ ...edit, writer: "model", fields: { amount: 2 } });
  const match = (previous: typeof batch, productId: number) =>
    draft({
      ...lineVersion(previous),
      writer: "wrapper",
      fields: { grocy_product_id: productId },
    });
  const rematched = match(match(suggested, 7), 8);
  assert.equal(rematched.lines[0]?.draft.grocy_product_id, 8);
  const barcode = { code: "01234565", amount: 1 };
  const confirmed = draft({
    ...lineVersion(rematched),
    fields: { amount: 3, barcode, barcode_format: "upc_e" },
  });
  const [line] = confirmed.lines;
  assert.ok(line);
  assert.deepEqual([line.revision, line.barcode_format], [5, "upc_e"]);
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
    ...lineVersion(confirmed),
    fields: { grocy_product_id: null },
  });
  assert.equal(cleared.lines[0]?.draft.grocy_product_id, null);
  assert.equal(cleared.lines[0]?.provenance.grocy_product_id, "browser");
  assert.throws(() => match(cleared, 8), {
    code: "grocery_field_sticky",
    issues: ["grocy_product_id"],
  });
  const resized = draft({
    ...lineVersion(cleared),
    fields: { barcode: { ...barcode, amount: 2 } },
  });
  assert.equal(resized.lines[0]?.barcode_format, "upc_e");
  const [retyped] = draft({
    ...lineVersion(resized),
    fields: { barcode: { code: "4006381333931", amount: 1 } },
  }).lines;
  assert.equal(retyped?.barcode_format, null);
  assert.equal(retyped?.draft.barcode_format, null);
});

test("locked lines and stale or foreign end requests are refused", (context) => {
  const { database, draft, end, addUser, read } = setup(context);
  const batch = draft();
  database.exec("UPDATE grocery_batch_lines SET state = 'ready'");
  const before = read();
  assert.throws(() => draft(lineVersion(batch)), {
    code: "grocery_line_locked",
  });
  assert.throws(() => end("cancel", batch, { batchRevision: 99 }), stale);
  const member = addUser("example-member");
  assert.throws(() => end("cancel", batch, { userId: member }), missing);
  assert.deepEqual(read(), before);
});

test("SQLite rejects a second active batch and the store caps lines at 40", (context) => {
  const { database, draft, read, end, lease } = setup(context);
  let batch = draft();
  assert.throws(() => draft(), stale);
  while (batch.lines.length < 40) batch = draft(version(batch));
  assert.deepEqual(
    batch.lines.map(({ number }) => number),
    Array.from({ length: 40 }, (_, index) => index + 1),
  );
  assert.throws(() => draft(version(batch)), { code: "grocery_batch_full" });
  assert.deepEqual(read(), batch);
  database.exec("UPDATE grocery_batch_lines SET state = 'ready'");
  const fence = lease(batch.id);
  end("discard");
  const count = database.prepare(
    "SELECT count(*) FROM grocery_batch_lines WHERE batch_id = ?",
  );
  assert.equal(count.pluck().get(batch.id), 0);
  assert.equal(renewGroceryBatchLease(database, fence, now), false);
  const next = draft();
  assert.notEqual(next.id, batch.id);
  const replay = { ...lineVersion(next), batchId: batch.id };
  assert.throws(() => draft(replay), stale);
});

test("batch writes require the configured owner and a current connection", (context) => {
  const { database, owner, addUser, draft, read, end, pantry } = setup(context);
  const member = addUser("example-member");
  assert.throws(() => draft({ userId: member }), missing);
  assert.throws(() => read(member), missing);
  const batch = draft();
  pantry.reset(owner.userId, true);
  assert.throws(() => draft(version(batch)), connectionChanged);
  assert.equal(read()?.connection, "changed");
  end("close");
  const next = draft();
  database.prepare("INSERT INTO pantry_backup_marker (id) VALUES (1)").run();
  recoverRequests(database, clock);
  assert.throws(() => draft(version(next)), stale);
  const restored = read();
  assert.equal(restored?.connection, "changed");
  assert.throws(() => draft(version(restored)), connectionChanged);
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

test("cancel marks a line with purchase evidence finished", (context) => {
  const { database, draft, end, lease, addRequest } = setup(context);
  const batch = draft();
  database.exec(markExecuting);
  const fence = lease(batch.id);
  addRequest(1, fence);
  database.exec(`
    UPDATE grocery_steps SET state = 'confirmed', transaction_id = '123', product_id = 7, stock_log_max = 0;
    UPDATE grocery_requests SET state = 'abandoned';
    UPDATE grocery_batch_lines SET state = 'ready';
  `);
  assert.throws(() => end("discard", batch), { code: "grocery_batch_kept" });
  end("cancel", batch);
  assert.equal(renewGroceryBatchLease(database, fence, now), false);
  const states = database.prepare("SELECT state FROM grocery_batch_lines");
  assert.deepEqual(states.pluck().all(), ["finished"]);
});

test("close rolls back while sending, then recovery permits reset and keeps purchase evidence", (context) => {
  const { database, draft, end, read, owner, pantry, lease, addRequest } =
    setup(context);
  const batch = draft(version(draft()));
  const batchId = batch.id;
  const checkBusy = () => {
    for (const action of ["discard", "cancel"] as const)
      assert.throws(() => end(action), busy);
  };
  database.exec(markExecuting);
  checkBusy();
  const fence = lease(batchId);
  const purchased = addRequest(1, fence);
  database.exec(`
    UPDATE grocery_batch_request_ids SET retired = 1;
    UPDATE grocery_batch_lines SET state = 'ready';
    UPDATE grocery_steps SET state = 'adopted', transaction_id = '123';
  `);
  checkBusy();
  database.exec("UPDATE grocery_requests SET state = 'binding_pending'");
  checkBusy();
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing' WHERE number = 2",
  );
  const sending = addRequest(2, fence);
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
  for (const request of [purchased, sending])
    assert.equal(request.read()?.request.state, "abandoned");
  assert.deepEqual(purchased.read()?.steps[0], step);
  assert.equal(sending.read()?.steps[0]?.state, "abandoned");
  const states = database.prepare(
    "SELECT state FROM grocery_batch_lines ORDER BY number",
  );
  assert.deepEqual(states.pluck().all(), ["finished", "cancelled"]);
  const newer = lease(draft().id);
  assert.deepEqual(end("close", batch), { batch_id: batchId, state: "closed" });
  assert.equal(renewGroceryBatchLease(database, newer, now), true);
});
