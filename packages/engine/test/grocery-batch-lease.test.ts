import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Database } from "better-sqlite3";
import { openDatabase, writeTransaction } from "../src/db.ts";
import { ownedFoodValues } from "../src/foods/create.ts";
import {
  acquireGroceryBatchLease,
  type BatchFence,
  releaseGroceryBatchLease,
  renewGroceryBatchLease,
} from "../src/grocery/batch-lease.ts";
import { createGroceryService, groceryPlan } from "../src/grocery/flow.ts";
import * as store from "../src/grocery/store.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { createPantryService } from "../src/pantry/service.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

const food = {
  name: "Example rice",
  serving_size: 50,
  serving_unit: "g",
  kcal: 170,
  provenance: "label" as const,
  source: "Example label",
};
const initialTime = Date.parse("2026-01-01T00:00:00.000Z");

function addBatch(database: Database, owner: number, state = "active") {
  const sql =
    "INSERT INTO grocery_batches (user_id, state, generation, restore_nonce) VALUES (?, ?, 1, ?)";
  const nonce = store.currentNonce(database);
  const result = database.prepare(sql).run(owner, state, nonce);
  return Number(result.lastInsertRowid);
}

function reserve(
  database: Database,
  owner: number,
  batchId: number,
  plan: string,
  mutationId: string,
) {
  const line =
    "INSERT INTO grocery_batch_lines (batch_id, number, state, plan) VALUES (?, 1, 'executing', ?)";
  const reservation =
    "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, ?, 1)";
  database.prepare(line).run(batchId, plan);
  database.prepare(reservation).run(owner, mutationId, batchId);
}

function setup(context: TestContext) {
  const { database, close } = openDatabase(":memory:");
  context.after(close);
  let now = initialTime;
  const clock = { now: () => new Date(now) };
  const insertUser = database.prepare(
    "INSERT INTO users (username, timezone, is_admin, created_at) VALUES (?, 'UTC', 0, ?)",
  );
  const addUser = (name: string) =>
    Number(insertUser.run(name, clock.now().toISOString()).lastInsertRowid);
  const owner = addUser("example-owner");
  const member = addUser("example-member");
  createPantryService({ database, config: grocy, ownerId: owner, clock });
  const batch = addBatch(database, owner);
  const mutationId = randomUUID();
  reserve(database, owner, batch, "{}", mutationId);
  const acquire = () => acquireGroceryBatchLease(database, owner, batch, now);
  const insert = (fence?: BatchFence, plan = "{}") =>
    writeTransaction(database, (scope) =>
      store.insertGroceryRequest(
        scope,
        {
          ownerId: owner,
          userId: owner,
          mutationId,
          plan,
          fence,
          generation: 1,
          restoreNonce: store.currentNonce(database),
          steps: ["stock_add"],
          food: { values: ownedFoodValues(food) },
        },
        clock,
      ),
    );
  return {
    database,
    owner,
    member,
    batch,
    mutationId,
    clock,
    acquire,
    insert,
    stepTime: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

test("SQLite limits each owner to one active batch and 40 line numbers", (context) => {
  const { database, owner, member, batch } = setup(context);
  assert.throws(() => addBatch(database, owner), {
    code: "SQLITE_CONSTRAINT_UNIQUE",
  });
  assert.ok(addBatch(database, member));
  const line =
    "INSERT INTO grocery_batch_lines (batch_id, number, state) VALUES (?, 41, 'draft')";
  assert.throws(() => database.prepare(line).run(batch), {
    code: "SQLITE_CONSTRAINT_CHECK",
  });
});

test("no REPLACE form can erase, reassign or revive a reservation", (context) => {
  const { database, owner, batch, mutationId } = setup(context);
  const retire =
    "UPDATE grocery_batch_request_ids SET retired = 1 WHERE mutation_id = ?";
  const insertId =
    "INSERT OR REPLACE INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number, retired) VALUES (?, ?, ?, 1, ?)";
  // Parent rows may be replaced; the foreign key still holds, so only the reservation must survive.
  const parents = new Set(["parent line", "parent batch"]);
  const forms: [string, (current: string) => unknown][] = [
    [
      "same id",
      () => database.prepare(insertId).run(owner, mutationId, batch, 0),
    ],
    [
      "other id for the current line",
      () => database.prepare(insertId).run(owner, randomUUID(), batch, 0),
    ],
    [
      "NULL retired",
      () => database.prepare(insertId).run(owner, randomUUID(), batch, null),
    ],
    [
      "retired id again",
      (current) => {
        database.prepare(retire).run(current);
        return database.prepare(insertId).run(owner, current, batch, 1);
      },
    ],
    [
      "un-retire through UPDATE",
      (current) => {
        database.prepare(retire).run(current);
        database.prepare(insertId).run(owner, randomUUID(), batch, 0);
        return database
          .prepare(
            "UPDATE OR REPLACE grocery_batch_request_ids SET retired = 0 WHERE mutation_id = ?",
          )
          .run(current);
      },
    ],
    [
      "NULL retired through UPDATE",
      (current) => {
        database.prepare(retire).run(current);
        return database
          .prepare(
            "UPDATE OR REPLACE grocery_batch_request_ids SET retired = NULL WHERE mutation_id = ?",
          )
          .run(current);
      },
    ],
    [
      "rowid",
      (current) => {
        database.prepare(retire).run(current);
        return database
          .prepare(
            "INSERT OR REPLACE INTO grocery_batch_request_ids (rowid, user_id, mutation_id, batch_id, line_number) VALUES (1, ?, ?, ?, 1)",
          )
          .run(owner, randomUUID(), batch);
      },
    ],
    [
      "parent line",
      () =>
        database
          .prepare(
            "INSERT OR REPLACE INTO grocery_batch_lines (batch_id, number, state) VALUES (?, 1, 'draft')",
          )
          .run(batch),
    ],
    [
      "parent batch",
      () =>
        database
          .prepare(
            "INSERT OR REPLACE INTO grocery_batches (id, user_id, state, generation, restore_nonce) VALUES (?, ?, 'active', 1, 'x')",
          )
          .run(batch, owner),
    ],
    [
      "DELETE",
      () => database.prepare("DELETE FROM grocery_batch_request_ids").run(),
    ],
  ];
  // These forms retire the original id before the refused statement, so it must stay retired.
  const retiredFirst = new Set([
    "retired id again",
    "un-retire through UPDATE",
    "NULL retired through UPDATE",
    "rowid",
  ]);
  const read =
    "SELECT retired FROM grocery_batch_request_ids WHERE mutation_id = ?";
  for (const [name, attempt] of forms) {
    database.prepare("SAVEPOINT form").run();
    try {
      if (parents.has(name)) attempt(mutationId);
      else assert.throws(() => attempt(mutationId), Error, name);
      const kept = database.prepare(read).all(mutationId);
      assert.deepEqual(
        kept,
        [{ retired: retiredFirst.has(name) ? 1 : 0 }],
        name,
      );
    } finally {
      database.prepare("ROLLBACK TO form").run();
      database.prepare("RELEASE form").run();
    }
  }
});

const reserved = { code: "grocery_batch_reserved" };
const stockEvidence = { product_id: 7, stock_log_max: 41 };

test("a renewed lease blocks takeover and a stale fence cannot insert, bind or claim", (context) => {
  const { database, owner, clock, acquire, insert, stepTime } = setup(context);
  const first = acquire();
  assert.ok(first);
  stepTime(60_000);
  const renew = () =>
    renewGroceryBatchLease(database, first, clock.now().getTime());
  assert.ok(renew());
  stepTime(60_000);
  assert.equal(acquire(), null);
  assert.throws(() => insert(first, "[]"), { code: "grocery_plan_changed" });
  assert.throws(() => insert(), reserved);
  const { request } = insert(first);
  assert.throws(() => insert(), reserved);
  const step = { request_id: request.id, number: 1 };
  const claimStep = (fence?: BatchFence) =>
    store.claimGroceryStep(database, step, clock, stockEvidence, fence);
  assert.throws(() => claimStep(), reserved);
  const claim = claimStep(first);
  assert.ok(claim);
  stepTime(119_999);
  assert.equal(acquire(), null);
  stepTime(1);
  const second = acquire();
  assert.ok(second);
  assert.equal(renew(), false);
  assert.equal(releaseGroceryBatchLease(database, first), false);
  assert.throws(() => insert(first), reserved);
  assert.throws(() => claimStep(first), reserved);
  const value = { transactionId: "example-purchase", rows: [] };
  const result = { status: "confirmed", value } as const;
  assert.equal(store.finalizeGroceryStep(database, claim, result, clock), true);
  const binding = {
    ownerId: owner,
    userId: owner,
    mutationId: randomUUID(),
    requestId: request.id,
    restoreNonce: store.currentNonce(database),
    expected: null,
    binding: { product_id: 7, stock_unit_id: 3, quantity_per_serving: 1 },
  };
  const bind = (fence?: BatchFence) =>
    store.bindGrocery(database, { ...binding, fence }, clock);
  assert.throws(() => bind(first), reserved);
  assert.equal(bind(second).state, "completed");
  assert.throws(() => bind(), reserved);
  assert.equal(releaseGroceryBatchLease(database, second), true);
});

test("reserved IDs survive retirement and a new generation or restore nonce blocks sending", (context) => {
  const { database, owner, mutationId, clock, acquire, insert } =
    setup(context);
  const fence = acquire();
  assert.ok(fence);
  const { request } = insert(fence);
  const abandon = {
    ownerId: owner,
    userId: owner,
    mutationId: randomUUID(),
    requestId: request.id,
  };
  assert.throws(() => store.abandonGrocery(database, abandon, clock), reserved);
  database.prepare("UPDATE pantry_connection SET generation = 2").run();
  const changed = { code: "grocery_connection_changed" };
  assert.throws(() => insert(fence), changed);
  const step = { request_id: request.id, number: 1 };
  const claim = () =>
    store.claimGroceryStep(database, step, clock, stockEvidence, fence);
  assert.throws(claim, changed);
  database.prepare("UPDATE pantry_connection SET generation = 1").run();
  database.prepare("INSERT INTO pantry_backup_marker (id) VALUES (1)").run();
  writeTransaction(database, (scope) =>
    store.recoverGroceries(scope, clock.now().toISOString()),
  );
  assert.throws(claim, changed);
  const abandonRequest =
    "UPDATE grocery_requests SET state = 'abandoned' WHERE id = ?";
  const retire =
    "UPDATE grocery_batch_request_ids SET retired = 1 WHERE mutation_id = ?";
  database.prepare(abandonRequest).run(request.id);
  database.prepare(retire).run(mutationId);
  assert.throws(() => insert(), reserved);
});

test("the browser cannot execute a reserved ID, and reset sees execute before request insert", async (context) => {
  let pantry: ReturnType<typeof createPantryService>;
  let grocery: ReturnType<typeof createGroceryService>;
  const pantryProxy = new Proxy({} as typeof pantry, {
    get: (_target, key) => Reflect.get(pantry, key),
  });
  const groceryProxy = new Proxy({} as typeof grocery, {
    get: (_target, key) => Reflect.get(grocery, key),
  });
  const { admin, database } = await twoUsers(context, "fallback", {
    pantry: pantryProxy,
    grocery: groceryProxy,
  });
  const owner = admin.user.id;
  const clock = { now: () => new Date(initialTime) };
  let suspendVendorRead = false;
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  pantry = createPantryService({
    database,
    config: grocy,
    ownerId: owner,
    clock,
    groceryInFlight: () => grocery.executeInFlight(),
  });
  grocery = createGroceryService({
    database,
    config: grocy,
    ownerId: owner,
    clock,
    refresh: async () => {},
    client: createGroceryClient({
      config: grocy,
      ownerId: owner,
      fetch: async () => {
        if (!suspendVendorRead) return Response.json({}, { status: 500 });
        entered.resolve();
        return reply.promise;
      },
    }),
  });
  const plan = groceryPlan.parse({
    food: { create: food },
    unit: { id: 3 },
    product: { id: 7 },
    location: { id: 4 },
    barcode: null,
    amount: 1,
    purchased_date: "2026-01-01",
    best_before_date: "never",
    quantity_per_serving: 1,
    food_seen: null,
    generation: 1,
    overlaps: [],
    restore_nonce: store.currentNonce(database),
    binding_seen: null,
  });
  const reservedId = randomUUID();
  const batch = addBatch(database, owner);
  reserve(database, owner, batch, JSON.stringify(plan), reservedId);
  const path = "/api/pantry/groceries";
  const execute = (mutation_id: string) =>
    json(admin, path, { mutation_id, plan });
  const reset = "/api/pantry/connection/reset";
  const refusal = await execute(reservedId);
  assert.equal(refusal.status, 409);
  assert.deepEqual(refusal.body.error, reserved);
  suspendVendorRead = true;
  const pending = execute(randomUUID());
  const replace = () => json(admin, reset, { replaced: true });
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail("Execute settled before its Grocy read")),
    ]);
    assert.equal(store.openGroceryCount(database), 0);
    const refusal = await replace();
    assert.equal(refusal.status, 409);
    assert.equal(readConnection(database)?.reset_required, 1);
    const fence = { user_id: owner, batch_id: batch, token: randomUUID() };
    const adopt = {
      request_mutation_id: reservedId,
      mutation_id: randomUUID(),
      number: 1,
      restore_nonce: plan.restore_nonce,
      object_id: 7,
    };
    await assert.rejects(grocery.adopt(owner, adopt, fence), {
      code: "grocery_busy",
    });
  } finally {
    reply.resolve(Response.json({}, { status: 500 }));
    assert.equal((await pending).status, 503);
  }
  assert.equal((await replace()).status, 200);
  assert.equal(readConnection(database)?.generation, 2);
});
