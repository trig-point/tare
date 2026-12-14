import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openDatabase, writeTransaction } from "../src/db.ts";
import { insertIntake } from "../src/logging/intake.ts";
import { OperationError } from "../src/operations/registry.ts";
import { createReconciliation } from "../src/pantry/reconcile.ts";
import { createPantryStock } from "../src/pantry/requests.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService } from "./support/pantry-fake.ts";
import { seedBatchInputs } from "./support/prep-batch-inputs.ts";

const config = {
  url: "http://grocy/api",
  apiKey: "invented-secret",
  username: "example-owner",
};
const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };

function setup(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tare-batch-source-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const connection = openDatabase(join(directory, "tare.sqlite"));
  context.after(connection.close);
  const { database } = connection;
  const person = (username: string) => {
    const id = Number(
      database
        .prepare(
          "INSERT INTO users (username, timezone, is_admin, created_at) VALUES (?, 'UTC', 0, ?)",
        )
        .run(username, clock.now().toISOString()).lastInsertRowid,
    );
    const food = (name: string) =>
      Number(
        database
          .prepare(
            "INSERT INTO foods (user_id, name, provenance) VALUES (?, ?, 'label')",
          )
          .run(id, name).lastInsertRowid,
      );
    return { id, food };
  };
  const owner = person(config.username);
  const member = person("example-member");
  createPantryService({ database, config, ownerId: owner.id, clock });
  const bind = (food: number, perServing = 0.5) =>
    database
      .prepare(
        "INSERT INTO pantry_bindings VALUES (?, 1, 'food', ?, 7, 2, ?, 'valid', 'token')",
      )
      .run(owner.id, food, perServing);
  const kicks: string[] = [];
  const stock = createPantryStock({
    config,
    ownerId: owner.id,
    clock,
    kick: () => kicks.push("kick"),
    report: assert.fail,
  });
  const batchOf = (
    who: typeof owner,
    inputs: { food: number; servings: number }[],
  ) => seedBatchInputs(database, who.id, inputs);
  const record = (
    who: typeof owner,
    batch: ReturnType<typeof batchOf>,
    created = true,
    effect = stock,
  ) =>
    writeTransaction(database, (scope) =>
      effect.recordBatch(
        scope,
        who.id,
        { id: batch.id },
        batch.inputs,
        created,
      ),
    );
  const count = (table: string) =>
    database.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
  return {
    database,
    owner,
    member,
    bind,
    kicks,
    stock,
    batchOf,
    record,
    count,
  };
}

test("a batch queues a request per bound input, records a reason for the unbound one, kicks once, and a replay adds nothing", (context) => {
  const { database, owner, bind, kicks, batchOf, record } = setup(context);
  const soup = owner.food("Synthetic soup");
  const salt = owner.food("Synthetic salt");
  bind(soup);
  const batch = batchOf(owner, [
    { food: soup, servings: 2 },
    { food: soup, servings: 4 },
    { food: salt, servings: 1 },
  ]);
  const outcomes = record(owner, batch);
  assert.deepEqual(
    outcomes.map(({ position, request_id, reason, state }) => [
      position,
      request_id !== null,
      reason,
      state,
    ]),
    [
      [0, true, null, "pending"],
      [1, true, null, "pending"],
      [2, false, "no_binding", null],
    ],
  );
  const requests = () =>
    database
      .prepare(
        "SELECT client_id, prep_batch_id, intake_id, state, quantity FROM pantry_requests ORDER BY client_id",
      )
      .all();
  const expected = [
    { client_id: `prep-batch:${batch.id}:0`, quantity: 1 },
    { client_id: `prep-batch:${batch.id}:1`, quantity: 2 },
  ].map((row) => ({
    ...row,
    prep_batch_id: batch.id,
    intake_id: null,
    state: "pending",
  }));
  assert.deepEqual(requests(), expected);
  assert.deepEqual(kicks, ["kick"]);
  assert.deepEqual(record(owner, batch, false), outcomes);
  assert.deepEqual(requests(), expected);
  assert.deepEqual(kicks, ["kick"]);
});

test("a disabled pantry and a person who is not the owner queue nothing and say why", (context) => {
  const { owner, member, bind, batchOf, record, count, database } =
    setup(context);
  const soup = owner.food("Synthetic soup");
  bind(soup);
  const off = createPantryStock({
    config: null,
    ownerId: null,
    clock,
    report: assert.fail,
  });
  const reasons = () =>
    database
      .prepare(
        "SELECT generation, reason FROM prep_input_outcomes ORDER BY batch_id",
      )
      .all();
  record(owner, batchOf(owner, [{ food: soup, servings: 1 }]), true, off);
  const theirs = member.food("Synthetic beans");
  record(member, batchOf(member, [{ food: theirs, servings: 1 }]));
  assert.deepEqual(reasons(), [
    { generation: null, reason: "disabled" },
    { generation: 1, reason: "not_owner" },
  ]);
  assert.equal(count("pantry_requests"), 0);
});

test("an overflow on a later input rolls back every request and outcome, with no kick", (context) => {
  const { owner, bind, batchOf, record, count, kicks } = setup(context);
  const soup = owner.food("Synthetic soup");
  const heavy = owner.food("Synthetic heavy");
  bind(soup);
  bind(heavy, 1e300);
  const batch = batchOf(owner, [
    { food: soup, servings: 2 },
    { food: heavy, servings: 1e10 },
  ]);
  assert.throws(
    () => record(owner, batch),
    (caught) =>
      caught instanceof OperationError && caught.code === "invalid_request",
  );
  assert.deepEqual(
    [count("pantry_requests"), count("prep_input_outcomes"), kicks.length],
    [0, 0, 0],
  );
});

test("the tables refuse a request on another person's batch, two sources, and an outcome with no generation", (context) => {
  const { database, owner, member, bind, batchOf, record, count } =
    setup(context);
  const soup = owner.food("Synthetic soup");
  bind(soup);
  const mine = batchOf(owner, [{ food: soup, servings: 1 }]);
  const theirs = batchOf(member, [
    { food: member.food("Synthetic beans"), servings: 1 },
  ]);
  record(owner, mine);
  const insert = (batchId: number, intakeId: number | null = null) =>
    database
      .prepare(
        "INSERT INTO pantry_requests (id, user_id, generation, client_id, intake_id, prep_batch_id, reference_kind, reference_id, product_id, stock_unit_id, quantity_per_serving, quantity, state, created_at) VALUES (?, ?, 1, ?, ?, ?, 'food', 1, 7, 2, 0.5, 1, 'pending', ?)",
      )
      .run(
        crypto.randomUUID(),
        owner.id,
        crypto.randomUUID(),
        intakeId,
        batchId,
        clock.now().toISOString(),
      );
  assert.throws(() => insert(theirs.id), /prep batch owner mismatch/);
  assert.throws(() => insert(mine.id, 1), /CHECK constraint failed/);
  assert.equal(count("pantry_requests"), 1);
  // A move to another owner is refused too, not only the first insert.
  assert.throws(
    () =>
      database.prepare("UPDATE pantry_requests SET user_id = ?").run(member.id),
    /prep batch owner mismatch/,
  );
  assert.throws(
    () =>
      database
        .prepare("UPDATE prep_input_outcomes SET generation = NULL")
        .run(),
    /CHECK constraint failed/,
  );
});

test("the reconcile view pairs each request with its batch or intake, for the owner and a predecessor owner", (context) => {
  const { database, owner, member, bind, batchOf, record, stock } =
    setup(context);
  const soup = owner.food("Synthetic soup");
  bind(soup);
  const batch = batchOf(owner, [{ food: soup, servings: 1 }]);
  const batchRequest = record(owner, batch)[0]?.request_id;
  const intakeRequest = writeTransaction(database, (scope) =>
    insertIntake(
      scope,
      {
        id: owner.id,
        username: config.username,
        is_admin: 0,
        timezone: "UTC",
        day_start_hour: 0,
      },
      {
        client_id: "logged",
        reference: { kind: "food", id: soup },
        servings: 1,
        claim: {},
      },
      clock,
      stock,
    ),
  ).stock?.request_id;
  const view = (ownerId: number) => {
    const { unresolved } = createReconciliation({
      database,
      ownerId,
      clock,
      stopping: () => false,
      refresh: () => {},
      report: assert.fail,
    }).list();
    return (id: string | null | undefined) =>
      unresolved.find(({ request_id }) => request_id === id);
  };
  const label = {
    batch_id: batch.id,
    recipe_name: "Synthetic lunch 0",
    position: 0,
    food_name: "Input 0",
  };
  const current = view(owner.id);
  assert.deepEqual(
    [current(batchRequest), current(intakeRequest)].map((row) => [
      row?.predecessor_owner,
      row?.intake?.name ?? null,
      row?.prep_batch,
    ]),
    [
      [false, null, label],
      [false, "Synthetic soup", null],
    ],
  );
  const predecessor = view(member.id);
  assert.deepEqual(
    [predecessor(batchRequest), predecessor(intakeRequest)].map((row) => [
      row?.predecessor_owner,
      row?.prep_batch,
    ]),
    [
      [true, label],
      [true, null],
    ],
  );
});
