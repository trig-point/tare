import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openDatabase, writeTransaction } from "../src/db.ts";
import { createPantryStock } from "../src/pantry/requests.ts";
import { listPrepBatchInputs } from "../src/queries/prep/list-prep-batch-inputs.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService } from "./support/pantry-fake.ts";

const config = {
  url: "http://grocy/api",
  apiKey: "invented-secret",
  username: "example-owner",
};
const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
const created = clock.now().toISOString();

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
        .run(username, created).lastInsertRowid,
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
  /** A planned batch with one stored input per entry of `servings`, in position order. */
  const batchOf = (
    who: typeof owner,
    inputs: { food: number; servings: number }[],
  ) => {
    const week = database
      .prepare(
        "INSERT INTO plan_weeks (user_id, start_day, created_at) VALUES (?, '2026-01-04', ?)",
      )
      .run(who.id, created).lastInsertRowid;
    const recipe = database
      .prepare(
        "INSERT INTO recipes (user_id, name, slot, containers, created_at, updated_at) VALUES (?, 'Synthetic lunch', 'Lunch', 1, ?, ?)",
      )
      .run(who.id, created, created).lastInsertRowid;
    const batchFood = who.food("Synthetic container");
    const id = Number(
      database
        .prepare(
          "INSERT INTO prep_batches (user_id, week_id, recipe_id, recipe_revision, recipe_name, slot, scale, containers, food_id, prep_day, week_revision, mutation_id, request_hash, created_at) VALUES (?, ?, ?, 1, 'Synthetic lunch', 'Lunch', 1, 1, ?, '2026-01-04', 1, ?, ?, ?)",
        )
        .run(
          who.id,
          week,
          recipe,
          batchFood,
          crypto.randomUUID(),
          "0".repeat(64),
          created,
        ).lastInsertRowid,
    );
    inputs.forEach((input, position) =>
      database
        .prepare(
          "INSERT INTO prep_batch_inputs (user_id, batch_id, position, food_id, servings, food_name, amount_text) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          who.id,
          id,
          position,
          input.food,
          input.servings,
          `Input ${position}`,
          `${input.servings} serving`,
        ),
    );
    return {
      id,
      inputs: listPrepBatchInputs(database, { user_id: who.id, batch_id: id }),
    };
  };
  const record = (
    who: typeof owner,
    batch: ReturnType<typeof batchOf>,
    createdNow = true,
  ) =>
    writeTransaction(database, (scope) =>
      stock.recordBatch(
        scope,
        who.id,
        { id: batch.id },
        batch.inputs,
        createdNow,
      ),
    );
  const requests = () =>
    database
      .prepare(
        "SELECT client_id, prep_batch_id, intake_id, state, quantity FROM pantry_requests ORDER BY client_id",
      )
      .all();
  return { database, owner, member, bind, kicks, batchOf, record, requests };
}

test("a batch with two bound inputs and one unbound makes two requests and one reason, once", (context) => {
  const { owner, bind, batchOf, record, requests } = setup(context);
  const soup = owner.food("Synthetic soup");
  const rice = owner.food("Synthetic rice");
  const salt = owner.food("Synthetic salt");
  bind(soup);
  bind(rice);
  const batch = batchOf(owner, [
    { food: soup, servings: 2 },
    { food: rice, servings: 3 },
    { food: salt, servings: 1 },
  ]);
  const outcomes = record(owner, batch);
  assert.deepEqual(
    outcomes.map(({ position, request_id, reason, state }) => ({
      position,
      requested: request_id !== null,
      reason,
      state,
    })),
    [
      { position: 0, requested: true, reason: null, state: "pending" },
      { position: 1, requested: true, reason: null, state: "pending" },
      { position: 2, requested: false, reason: "no_binding", state: null },
    ],
  );
  const expected = [
    { client_id: `prep-batch:${batch.id}:0`, quantity: 1 },
    { client_id: `prep-batch:${batch.id}:1`, quantity: 1.5 },
  ].map((row) => ({
    ...row,
    prep_batch_id: batch.id,
    intake_id: null,
    state: "pending",
  }));
  assert.deepEqual(requests(), expected);
  record(owner, batch, false);
  assert.deepEqual(requests(), expected);
});
