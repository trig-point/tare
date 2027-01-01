import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { openDatabase, writeTransaction } from "../src/db.ts";
import { ownedFoodValues } from "../src/foods/create.ts";
import {
  acquireGroceryBatchLease,
  type BatchFence,
  releaseGroceryBatchLease,
  renewGroceryBatchLease,
} from "../src/grocery/batch-lease.ts";
import { createGroceryService } from "../src/grocery/flow.ts";
import { groceryPlan } from "../src/grocery/proposal.ts";
import * as store from "../src/grocery/store.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService, grocy } from "./support/pantry-fake.ts";

const food = {
  name: "Example rice",
  serving_size: 50,
  serving_unit: "g",
  kcal: 170,
  provenance: "label" as const,
  source: "Example label",
};

function setup(context: TestContext) {
  const { database, close } = openDatabase(":memory:");
  context.after(close);
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const clock = { now: () => new Date(now) };
  const owner = 1;
  const batch = 1;
  database.exec(`
    INSERT INTO users (id, username, timezone, is_admin, created_at)
      VALUES (1, 'example-owner', 'UTC', 0, '2026-01-01T00:00:00.000Z');
    INSERT INTO grocery_batches (id, user_id, state, generation, restore_nonce)
      SELECT 1, 1, 'active', 1, nonce FROM grocery_restore_nonce;
    INSERT INTO grocery_batch_lines (batch_id, number, state, plan)
      VALUES (1, 1, 'executing', '{}');
  `);
  const mutationId = randomUUID();
  database
    .prepare(
      "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, ?, 1)",
    )
    .run(owner, mutationId, batch);
  const options = { database, config: grocy, ownerId: owner, clock };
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
  const advance = (milliseconds: number) => {
    now += milliseconds;
  };
  return {
    database,
    owner,
    options,
    batch,
    mutationId,
    acquire,
    insert,
    advance,
  };
}

test("no REPLACE form can erase, reassign or revive a reservation", (context) => {
  const { database, owner, batch, mutationId } = setup(context);
  const other = randomUUID();
  const table = "grocery_batch_request_ids";
  const replace = `INSERT OR REPLACE INTO ${table} (user_id, mutation_id, batch_id, line_number, retired) VALUES (?, ?, ?, 1, ?)`;
  const retire = `UPDATE ${table} SET retired = 1 WHERE mutation_id = ?`;
  const update = (set: string) =>
    `UPDATE OR REPLACE ${table} SET ${set} WHERE mutation_id = ?`;
  const rowid = `INSERT OR REPLACE INTO ${table} (rowid, user_id, mutation_id, batch_id, line_number) VALUES (1, ?, ?, ?, 1)`;
  const runReplace = (id: string, retired: number | null) =>
    database.prepare(replace).run(owner, id, batch, retired);
  const runUpdate = (set: string) =>
    database.prepare(update(set)).run(mutationId);
  const refused = [
    ["same id", 0, () => runReplace(mutationId, 0)],
    ["other id", 0, () => runReplace(other, 0)],
    ["NULL retired", 0, () => runReplace(other, null)],
    ["retired id", 1, () => runReplace(mutationId, 1)],
    ["un-retire", 1, () => runUpdate("retired = 0")],
    ["NULL through UPDATE", 1, () => runUpdate("retired = NULL")],
    ["rowid", 1, () => database.prepare(rowid).run(owner, other, batch)],
    ["DELETE", 0, () => database.prepare(`DELETE FROM ${table}`).run()],
  ] as const;
  const read = `SELECT retired FROM ${table} WHERE mutation_id = ?`;
  const survives = (name: string, retired: number, run: () => void) => {
    database.exec("SAVEPOINT form");
    try {
      run();
      assert.deepEqual(
        database.prepare(read).all(mutationId),
        [{ retired }],
        name,
      );
    } finally {
      database.exec("ROLLBACK TO form; RELEASE form");
    }
  };
  for (const [name, retired, run] of refused)
    survives(name, retired, () => {
      if (retired) database.prepare(retire).run(mutationId);
      if (name === "un-retire") runReplace(other, 0);
      assert.throws(run, Error, name);
    });

  database.exec(`
    CREATE TABLE cascade_control (batch_id INTEGER, number INTEGER,
      FOREIGN KEY (batch_id, number) REFERENCES grocery_batch_lines(batch_id, number) ON DELETE CASCADE);
  `);
  const control = database.prepare("SELECT * FROM cascade_control");
  database.prepare("INSERT INTO cascade_control VALUES (?, 1)").run(batch);
  survives("line REPLACE", 0, () => {
    database
      .prepare(
        "INSERT OR REPLACE INTO grocery_batch_lines (batch_id, number, state) VALUES (?, 1, 'draft')",
      )
      .run(batch);
    assert.deepEqual(control.all(), []);
  });
  assert.deepEqual(control.all(), [{ batch_id: batch, number: 1 }]);
  survives("batch REPLACE", 0, () => {
    database
      .prepare(
        "INSERT OR REPLACE INTO grocery_batches (id, user_id, state, generation, restore_nonce) VALUES (?, ?, 'active', 1, 'example')",
      )
      .run(batch, owner);
  });
});

const reserved = { code: "grocery_batch_reserved" };
const stockEvidence = { product_id: 7, stock_log_max: 41 };

test("a claimed response is recorded after takeover and a stale fence cannot bind", (context) => {
  const { database, owner, options, mutationId, acquire, insert, advance } =
    setup(context);
  const { clock } = options;
  const now = () => clock.now().getTime();
  createPantryService(options);
  const first = acquire();
  assert.ok(first);
  assert.equal(acquire(), null);
  assert.throws(() => insert(), reserved);
  assert.throws(() => insert(first, "[]"), { code: "grocery_plan_changed" });
  const { request } = insert(first);
  const step = { request_id: request.id, number: 1 };
  const claimStep = (fence?: BatchFence) =>
    store.claimGroceryStep(database, step, clock, stockEvidence, fence);
  assert.throws(() => claimStep(), reserved);
  assert.throws(
    () =>
      store.abandonGrocery(
        database,
        {
          ownerId: owner,
          userId: owner,
          mutationId: randomUUID(),
          requestId: request.id,
        },
        clock,
      ),
    reserved,
  );
  advance(60_000);
  const claim = claimStep(first);
  assert.ok(claim);
  advance(119_999);
  assert.equal(acquire(), null);
  advance(1);
  const second = acquire();
  assert.ok(second);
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
  assert.throws(() => bind(), reserved);
  assert.throws(() => bind(first), reserved);
  assert.equal(releaseGroceryBatchLease(database, first), false);
  assert.equal(renewGroceryBatchLease(database, first, now()), false);
  assert.equal(bind(second).state, "completed");
  assert.throws(() => bind(), reserved);
  database
    .prepare(
      "UPDATE grocery_batch_request_ids SET retired = 1 WHERE mutation_id = ?",
    )
    .run(mutationId);
  assert.throws(() => insert(), reserved);
  assert.throws(() => insert(second), reserved);
  assert.equal(releaseGroceryBatchLease(database, second), true);
});

test("reset checks an in-flight execute inside its transaction and fenced adopt rejects asynchronously", async (context) => {
  const { database, owner, batch, mutationId, options } = setup(context);
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  let holding = false;
  const grocery = createGroceryService({
    ...options,
    refresh: async () => {},
    client: createGroceryClient({
      ...options,
      fetch: async () => {
        if (!holding) return Response.json({}, { status: 500 });
        entered.resolve();
        return reply.promise;
      },
    }),
  });
  const pantry = createPantryService({
    ...options,
    groceryInFlight: () => {
      assert.equal(database.inTransaction, true);
      return grocery.executeInFlight();
    },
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
  const execute = (mutation_id: string) =>
    grocery.execute(owner, { mutation_id, plan });
  await assert.rejects(execute(mutationId), { status: 409, ...reserved });
  holding = true;
  const pending = assert.rejects(execute(randomUUID()), { status: 503 });
  const replace = () => pantry.reset(owner, true);
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail("Execute settled before its Grocy read")),
    ]);
    assert.equal(store.openGroceryCount(database), 0);
    assert.throws(replace, { status: 409, code: "pantry_requests_unresolved" });
    assert.equal(readConnection(database)?.reset_required, 1);
    const fence = { user_id: owner, batch_id: batch, token: randomUUID() };
    const adopt = {
      request_mutation_id: mutationId,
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
    await pending;
  }
  replace();
  assert.equal(readConnection(database)?.generation, 2);
});
