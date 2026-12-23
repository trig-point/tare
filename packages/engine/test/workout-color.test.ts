import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { operations } from "../src/operations/index.ts";
import { executeOperation } from "../src/operations/registry.ts";
import { insertAccount } from "../src/queries/insert-account.ts";
import { dummyHash, fixture, issuedAt } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";

test("a workout color is saved per person, refused when malformed, and cleared by null", async (context) => {
  const { database, admin } = fixture(context);
  const other = insertAccount(database, {
    username: "second-person",
    password_hash: "example-hash",
    access_email: null,
    timezone: "UTC",
    is_admin: 0,
    created_at: issuedAt.toISOString(),
  });
  assert.ok(other);
  const run = (name: string, input: unknown, person = admin) => {
    const operation = operations.find((entry) => entry.name === name);
    assert.ok(operation);
    return executeOperation(
      operation,
      input,
      { credential: "session", person },
      {
        database,
        config: loadConfig({ DATABASE_URL: ":memory:" }),
        clock: { now: () => issuedAt },
        dummyHash,
        verifyPassword: async () => false,
        signInLimiter: { waiting: 0 },
      },
    );
  };
  const read = async (person = admin) =>
    (await run("read_workout_color", {}, person)).body;

  assert.deepEqual(await read(), { color: null });
  await run("save_workout_color", { color: "#1a7f64" });
  assert.deepEqual(await read(), { color: "#1a7f64" });
  assert.deepEqual(await read(other), { color: null });

  for (const color of ["#1A7F64", "#fff", "1a7f64", "#1a7f6g", "red", ""])
    await assert.rejects(run("save_workout_color", { color }), {
      code: "invalid_request",
    });
  await assert.rejects(run("save_workout_color", {}), {
    code: "invalid_request",
  });
  assert.throws(
    () => database.prepare("UPDATE users SET workout_color = 'red'").run(),
    /CHECK/,
  );
  assert.deepEqual(await read(), { color: "#1a7f64" });

  await run("save_workout_color", { color: null });
  assert.deepEqual(await read(), { color: null });
});
