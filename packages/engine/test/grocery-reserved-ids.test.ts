import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { applyMigrations } from "../src/db.ts";
import {
  type GroceryService,
  groceryPlan,
  groceryProposal,
  legacyGroceryPlan,
} from "../src/grocery/flow.ts";
import {
  isRunnerId,
  newRunnerId,
  runnerIdPattern,
} from "../src/grocery/reserved-ids.ts";
import * as store from "../src/grocery/store.ts";
import { mcpSession } from "./auth-support.ts";
import { clock, rice, setup } from "./support/grocery-runner.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";

const reserved = { status: 409, code: "grocery_reserved" };
const existing = { ...rice, unit: { id: 10 }, location: { id: 10 } };
const regularId = "00000000-0000-4000-8000-000000000001";

test("runner ids have a lowercase reserved format outside the UUID namespace", () => {
  const id = newRunnerId();
  assert.equal(id.length, 36);
  assert.match(id, runnerIdPattern);
  assert.equal(id[0], "r");
  assert.ok(isRunnerId(id.toUpperCase()));
  assert.equal(isRunnerId(randomUUID()), false);
  for (const value of [id, id.toUpperCase()])
    assert.equal(z.uuid().safeParse(value).success, false);
});

test("HTTP and MCP reject runner ids in public grocery inputs", async (context) => {
  const { admin, app, database, methods, wired } = await setup(context);
  const service = wired.grocery as GroceryService;
  const { plan } = await service.propose(admin.user.id, rice);
  assert.ok(plan);
  const agent = await mcpSession(context, { app, database }, admin.user.id);
  const runner = newRunnerId();
  const decision = {
    mutation_id: randomUUID(),
    request_mutation_id: randomUUID(),
  };
  const adopt = {
    ...decision,
    number: 1,
    restore_nonce: plan.restore_nonce,
    object_id: 1,
  };
  methods.length = 0;
  for (const [name, path, input] of [
    ["execute_grocery", "", { mutation_id: runner, plan }],
    [
      "execute_grocery",
      "",
      { mutation_id: regularId, plan: { ...plan, overlaps: [runner] } },
    ],
    ["adopt_grocery_step", "/adopt", { ...adopt, mutation_id: runner }],
    ["adopt_grocery_step", "/adopt", { ...adopt, request_mutation_id: runner }],
    ["abandon_grocery", "/abandon", { ...decision, mutation_id: runner }],
    [
      "abandon_grocery",
      "/abandon",
      { ...decision, request_mutation_id: runner },
    ],
    ["read_grocery", "/status", { mutation_id: runner }],
  ] as const) {
    assert.deepEqual(await json(admin, `/api/pantry/groceries${path}`, input), {
      status: 400,
      body: { error: { code: "invalid_request" } },
    });
    const result = await agent.callTool({ name, arguments: input });
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.content),
      /MCP error -32602.*Invalid UUID/,
    );
  }
  assert.deepEqual(methods, []);
});

test("the internal entry shares admission and keeps legacy execution and bind replay intact", async (context) => {
  const { admin, changes, database, fake, tables, wired } =
    await setup(context);
  const service = wired.grocery as GroceryService;
  const userId = admin.user.id;
  const { plan } = await service.propose(userId, rice);
  assert.ok(plan);
  const runner = newRunnerId();
  const input = { mutation_id: runner, plan };
  const before = changes();
  await assert.rejects(service.execute(userId, input), reserved);
  await assert.rejects(
    service.execute(userId, { ...input, mutation_id: runner.toUpperCase() }),
    reserved,
  );
  await assert.rejects(
    service.executeReserved(userId, { ...input, mutation_id: regularId }),
    { code: "invalid_request" },
  );
  assert.deepEqual(changes(), before);

  const held = fake.hold("/stock/products/10/add");
  const pending = service.executeReserved(userId, input);
  try {
    await Promise.race([held.reached, pending]);
    await assert.rejects(
      service.execute(userId, { ...input, mutation_id: regularId }),
      { code: "grocery_busy" },
    );
  } finally {
    held.release();
  }
  const completed = await pending;
  assert.equal(completed.request?.state, "completed");
  assert.deepEqual(await service.executeReserved(userId, input), completed);
  assert.equal(tables.stock_log?.length, 1);
  const ordinary = {
    ...existing,
    food: { create: { ...rice.food.create, name: "Example oats" } },
    product: { create: { name: "Example oats" } },
    barcode: null,
  };
  const proposed = await service.propose(userId, ordinary);
  assert.ok(proposed.plan);
  const ordinaryInput = { mutation_id: regularId, plan: proposed.plan };
  const result = await service.execute(userId, ordinaryInput);
  assert.equal(result.request?.state, "completed");
  assert.deepEqual(await service.execute(userId, ordinaryInput), result);
  assert.equal(tables.stock_log?.length, 2);
  const bindIds = database
    .prepare<[], { mutation_id: string }>(
      "SELECT mutation_id FROM grocery_decisions WHERE decision = 'bind' ORDER BY request_id",
    )
    .all();
  const [runnerBind, ordinaryBind] = bindIds;
  assert.ok(runnerBind && ordinaryBind);
  assert.match(runnerBind.mutation_id, runnerIdPattern);
  assert.equal(
    ordinaryBind.mutation_id,
    "741f7346-214d-84dc-4be8-299c36873f42",
  );
});

test("reserved decisions stay closed before replay and hidden from public status", async (context) => {
  const { admin, changes, database, grocyState, wired } = await setup(context);
  const service = wired.grocery as GroceryService;
  const userId = admin.user.id;
  const proposal = await service.propose(userId, rice);
  assert.ok(proposal.plan);
  grocyState.loseAdd = true;
  const runner = newRunnerId();
  const input = { mutation_id: runner, plan: proposal.plan };
  const lost = await service.executeReserved(userId, input);
  assert.equal(lost.request?.steps.at(-1)?.state, "uncertain");
  const found = store.readGrocery(database, userId, runner);
  assert.ok(found);
  const stored = groceryPlan.parse(JSON.parse(found.request.plan));
  assert.deepEqual(stored.overlaps, []);
  const overlap = groceryProposal.parse(
    await service.propose(userId, {
      ...existing,
      food: { food_id: found.request.food_id },
      product: { id: 10 },
      barcode: null,
    }),
  ).plan;
  assert.deepEqual(overlap?.overlaps, [runner]);
  assert.equal(legacyGroceryPlan.safeParse(overlap).success, false);

  const decision = { mutation_id: randomUUID(), request_mutation_id: runner };
  const proof = {
    number: 5,
    restore_nonce: stored.restore_nonce,
    transaction_id: "9000",
  };
  const storeInput = {
    userId,
    ownerId: userId,
    mutationId: decision.mutation_id,
    requestId: found.request.id,
  };
  const before = changes();
  await assert.rejects(
    service.adopt(userId, {
      ...decision,
      number: proof.number,
      restore_nonce: proof.restore_nonce,
    }),
    reserved,
  );
  await assert.rejects(
    service.adopt(userId, { ...decision, ...proof }),
    reserved,
  );
  assert.throws(() => service.abandon(userId, decision), reserved);
  await assert.rejects(service.status(userId, runner), reserved);
  assert.throws(
    () =>
      store.adoptGroceryStep(
        database,
        {
          ...storeInput,
          number: 5,
          restoreNonce: proof.restore_nonce,
          proof: { transaction_id: "9000", product_id: 10 },
        },
        clock,
      ),
    reserved,
  );
  assert.throws(
    () => store.abandonGrocery(database, storeInput, clock),
    reserved,
  );
  assert.deepEqual(changes(), before);

  const record = database.prepare(
    "INSERT INTO grocery_decisions VALUES (?, ?, ?, ?, NULL, 'bind', 'completed', ?)",
  );
  record.run(
    userId,
    decision.mutation_id,
    "a".repeat(64),
    found.request.id,
    clock.now().toISOString(),
  );
  assert.throws(() => service.abandon(userId, decision), reserved);
  assert.throws(
    () => store.abandonGrocery(database, storeInput, clock),
    reserved,
  );
  const ordinary = await service.propose(userId, {
    ...existing,
    food: { create: { ...rice.food.create, name: "Example oats" } },
    product: { create: { name: "Example oats" } },
    barcode: null,
  });
  assert.ok(ordinary.plan);
  await service.execute(userId, {
    mutation_id: regularId,
    plan: ordinary.plan,
  });
  assert.throws(
    () =>
      store.abandonGrocery(
        database,
        { ...storeInput, mutationId: runner, requestId: found.request.id + 1 },
        clock,
      ),
    reserved,
  );
  assert.deepEqual(
    (await json(admin, "/api/pantry/groceries/status", {})).body.open,
    [{ mutation_id: regularId, state: "open" }],
  );
  assert.equal(store.openGroceryCount(database), 2);
  assert.equal(store.openGroceries(database, 100).length, 2);
  service.abandon(userId, {
    mutation_id: randomUUID(),
    request_mutation_id: regularId,
  });
  assert.equal(
    (await json(admin, "/api/pantry/connection/reset", { replaced: true })).body
      .error.code,
    "pantry_requests_unresolved",
  );
  database
    .prepare("UPDATE grocery_requests SET state = 'abandoned' WHERE id = ?")
    .run(found.request.id);
  const abandoned = changes();
  await assert.rejects(service.execute(userId, input), reserved);
  assert.deepEqual(changes(), abandoned);
});

for (const collision of ["none", "request", "decision", "batch"] as const) {
  test(`migration handles ${collision} id collision`, async (context) => {
    const { admin, database, grocyState, wired } = await setup(context);
    const service = wired.grocery as GroceryService;
    const userId = admin.user.id;
    const { plan } = await service.propose(userId, rice);
    assert.ok(plan);
    const directory = mkdtempSync(join(tmpdir(), "tare-reserved-migration-"));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const migrations = new URL("../migrations/", import.meta.url);
    const prior = pathToFileURL(directory + sep);
    for (const name of readdirSync(migrations).filter((name) => name < "0065"))
      cpSync(new URL(name, migrations), join(directory, name));
    database
      .prepare("DELETE FROM schema_migrations WHERE name = ?")
      .run("0065_grocery_reserved_id_assertion.sql");
    applyMigrations(database, prior);
    const runner = newRunnerId();
    const mutation_id = collision === "request" ? runner : regularId;
    if (collision === "request") {
      grocyState.loseAdd = true;
      assert.equal(
        (await service.executeReserved(userId, { mutation_id, plan })).request
          ?.state,
        "open",
      );
    } else await service.execute(userId, { mutation_id, plan });
    const found = store.readGrocery(database, userId, mutation_id);
    assert.ok(found);
    if (collision === "decision")
      database
        .prepare(
          "INSERT INTO grocery_decisions VALUES (?, ?, ?, ?, NULL, 'bind', 'completed', ?)",
        )
        .run(
          userId,
          runner.toUpperCase(),
          "b".repeat(64),
          found.request.id,
          clock.now().toISOString(),
        );
    database
      .prepare(
        "INSERT INTO grocery_batches (id, user_id, state, generation, restore_nonce) VALUES (1, ?, 'active', 1, ?)",
      )
      .run(userId, plan.restore_nonce);
    database.exec(
      "INSERT INTO grocery_batch_lines (batch_id, number, state) VALUES (1, 1, 'draft')",
    );
    const reserve = database.prepare(
      "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, 1, 1)",
    );
    if (collision === "batch") reserve.run(userId, runner);
    if (collision === "none") {
      applyMigrations(database);
      assert.equal(reserve.run(userId, runner).changes, 1);
    } else {
      assert.throws(
        () => applyMigrations(database),
        /CHECK constraint failed: ok = 1/,
      );
    }
  });
}
