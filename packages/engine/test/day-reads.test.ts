import assert from "node:assert/strict";
import { readLedger } from "../src/days/ledger.ts";
import { writeTransaction } from "../src/db.ts";
import { insertIntake } from "../src/logging/intake.ts";
import { numbersFrom } from "../src/logging/schemas.ts";
import {
  assertionHeader,
  fixture,
  mcpSession,
  requestedWith,
  signAccessToken,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

test("ledger totals distinguish complete, partial, empty and all-unknown snapshots", (context) => {
  const { database, admin } = fixture(context);
  database
    .prepare(
      "INSERT INTO foods (user_id, name, kcal, protein_g, carbs_g, fat_g, provenance, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(admin.id, "Example portion", 100, 10, 20, 3, "label", "Example box");
  const clock = { now: () => new Date("2026-01-02T12:00:00.000Z") };
  const log = (input: Parameters<typeof insertIntake>[2]) =>
    writeTransaction(database, (scope) =>
      insertIntake(scope, admin, input, clock, "suppress"),
    );
  const first = log({
    client_id: "catalog",
    reference: { kind: "food", id: 1 },
    servings: 2,
    claim: {},
  }).entry;
  const second = log({
    client_id: "typed",
    name: "Example bite",
    numbers: numbersFrom({
      kcal: 50,
      protein_g: 5,
      carbs_g: 2,
      fat_g: 0,
      fiber_g: 2,
    }),
    claim: {},
  }).entry;
  database.prepare("UPDATE foods SET kcal = ? WHERE id = ?").run(999, 1);
  const ledger = readLedger(database, admin.id, first.day);
  assert.deepEqual(ledger.entries, [first, second]);
  for (const [key, total, complete, known_subtotal] of [
    ["kcal", 250, true, 250],
    ["protein_g", 25, true, 25],
    ["carbs_g", 42, true, 42],
    ["fat_g", 6, true, 6],
    ["fiber_g", null, false, 2],
  ] as const)
    assert.deepEqual(ledger.totals[key], { total, complete, known_subtotal });
  const empty = readLedger(database, admin.id, "2026-01-03");
  assert.deepEqual(empty.entries, []);
  for (const total of Object.values(empty.totals))
    assert.deepEqual(total, { total: 0, complete: true, known_subtotal: 0 });
  database
    .prepare(
      "UPDATE intake_entries SET kcal = NULL, protein_g = NULL, carbs_g = NULL, fat_g = NULL, fiber_g = NULL WHERE user_id = ?",
    )
    .run(admin.id);
  for (const total of Object.values(
    readLedger(database, admin.id, first.day).totals,
  ))
    assert.deepEqual(total, {
      total: null,
      complete: false,
      known_subtotal: 0,
    });
});

for (const mode of ["fallback", "access"] as const)
  test(`day reads preserve the boundary, exact matches and ownership in ${mode}`, async (context) => {
    const { app, database, admin, member, setNow } = await twoUsers(
      context,
      mode,
    );
    const send = async (person: typeof admin, path: string, body?: unknown) => {
      const response = await person.request(
        path,
        body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) },
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const find = (person: typeof admin, name: string, brand?: string) =>
      send(person, "/api/foods/find", { name, brand });
    const noMatch = { result: "no_match", foods: [] };
    const food = database.prepare(
      "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance) VALUES (?, ?, ?, ?, ?, ?)",
    );
    food.run(admin.user.id, "Example Straße", 1, "portion", 100, "estimated");
    food.run(admin.user.id, "Example no basis", null, null, 100, "estimated");
    database
      .prepare(
        "INSERT INTO source_foods (source, source_key, name, brand, serving_size, serving_unit, kcal, provenance, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "off",
        "example-key",
        "Example shared",
        "Example brand",
        100,
        "g",
        80,
        "label",
        "2026-01-01T00:00:00.000Z",
      );
    const network = context.mock.method(globalThis, "fetch", async () => {
      throw new Error("Unexpected network request");
    });
    await assert.rejects(
      fetch("https://example.invalid"),
      /Unexpected network/,
    );
    network.mock.resetCalls();
    const own = await find(admin, " EXAMPLE STRASSE ");
    assert.deepEqual(
      [own.result, own.foods[0].reference, own.foods[0].nutrients.kcal],
      [
        "match",
        { kind: "food", id: 1 },
        { amount: 100, provenance: "estimated" },
      ],
    );
    for (const name of ["Example Stra", "Example no basis"])
      assert.deepEqual(await find(admin, name), noMatch);
    assert.deepEqual(await find(member, "Example Straße"), noMatch);
    const cached = await find(member, "EXAMPLE SHARED", "EXAMPLE BRAND");
    assert.deepEqual(
      [cached.result, cached.foods[0].reference, cached.foods[0].serving],
      [
        "match",
        { kind: "source_food", id: 1 },
        { dimension: "mass", amount: 100, unit: "g" },
      ],
    );
    assert.deepEqual(
      await find(admin, "Example shared", "Wrong brand"),
      noMatch,
    );
    food.run(admin.user.id, "Example Straße", 1, "portion", 200, "estimated");
    assert.deepEqual(await find(admin, "Example Straße"), {
      result: "ambiguous",
      foods: [],
    });
    for (const body of [
      {},
      { name: " " },
      { name: 42 },
      { name: "Example shared", brand: "" },
      { name: "Example shared", user_id: admin.user.id },
    ]) {
      const response = await member.request("/api/foods/find", {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
    assert.equal(network.mock.callCount(), 0);
    database
      .prepare("UPDATE users SET timezone = ? WHERE id IN (?, ?)")
      .run("Asia/Dubai", admin.user.id, member.user.id);
    const boundaryStart = "2025-12-31T23:59:59.000Z";
    if (mode === "access")
      for (const person of [admin, member]) {
        const headers = assertionHeader(
          await signAccessToken({
            email: person.credentials.email,
            iat: Date.parse(boundaryStart) / 1000,
          }),
        );
        person.request = async (path, init = {}) =>
          app.request(path, {
            ...init,
            headers: { ...headers, ...requestedWith },
          });
      }
    setNow(boundaryStart);
    const logged = await admin.request("/api/intake", {
      method: "POST",
      body: JSON.stringify({
        client_id: "before",
        food_id: own.foods[0].reference.id,
        servings: 2,
      }),
    });
    assert.equal(logged.status, 201);
    const { entry } = await logged.json();
    for (const person of [admin, member])
      assert.equal(
        (
          await person.request("/api/weights", {
            method: "POST",
            body: JSON.stringify({ client_id: "today-weight", weight_kg: 70 }),
          })
        ).status,
        201,
      );
    const before = await send(admin, "/api/today");
    assert.equal(before.timezone, "Asia/Dubai");
    assert.deepEqual(
      [before.day, before.entries, before.totals.kcal.total],
      [
        "2025-12-31",
        [
          {
            ...entry,
            food_choice: {
              eating_out_default: false,
              can_tag_eating_out: true,
            },
          },
        ],
        200,
      ],
    );
    assert.deepEqual((await send(member, "/api/today")).entries, []);
    assert.deepEqual(
      before.weights.map((weight: { user_id: number }) => weight.user_id),
      [admin.user.id],
    );
    setNow("2026-01-01T00:00:00.000Z");
    const after = await send(admin, "/api/today");
    assert.deepEqual(after.weights, []);
    assert.deepEqual(
      [after.day, after.entries, after.totals.kcal.total],
      ["2026-01-01", [], 0],
    );
  });

test("food search matches every word of a name in the person's own foods and cached foods", async (context) => {
  const setup = await twoUsers(context, "access");
  const { database, admin, member } = setup;
  const food = database.prepare(
    "INSERT INTO foods (user_id, name, serving_size, serving_unit, provenance) VALUES (?, ?, ?, ?, 'label')",
  );
  food.run(admin.user.id, "Jasmine rice (Example), dry", 45, "g");
  food.run(admin.user.id, "Example soup", null, null);
  food.run(member.user.id, "Example brown rice", 1, "cup");
  const cache = database.prepare(
    "INSERT INTO source_foods (source, source_key, name, brand, kcal, protein_g, provenance, fetched_at) VALUES ('off', ?, ?, 'Example brand', 160, 4, 'label', '2026-01-01T00:00:00.000Z')",
  );
  cache.run("example-rice", "Example rice");
  cache.run("example-oats", "Example oats");
  const match = (kind: string, id: number, name: string, serving: unknown) => ({
    reference: { kind, id },
    eating_out_default: false,
    can_tag_eating_out: false,
    restaurant: null,
    kcal_low: null,
    kcal_high: null,
    source: kind === "food" ? null : "off",
    name,
    brand: kind === "food" ? null : "Example brand",
    serving,
    kcal: kind === "food" ? null : 160,
    protein_g: kind === "food" ? null : 4,
  });
  const cached = match("source_food", 1, "Example rice", null);
  const search = async (person: typeof admin, name: string) => {
    const response = await person.request("/api/foods/search", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).foods;
  };
  const jasmine = match("food", 1, "Jasmine rice (Example), dry", "45 g");
  assert.deepEqual(await search(admin, "RICE"), [jasmine, cached]);
  const agent = await mcpSession(context, setup, admin.user.id);
  const words = { name: "search_foods", arguments: { name: "dry JASMINE" } };
  assert.deepEqual((await agent.callTool(words)).structuredContent, {
    foods: [jasmine],
  });
  database
    .prepare(
      "INSERT INTO regular_meals (user_id, food_id, baseline, archived_at, created_at) VALUES (?, 2, 'label', ?, ?)",
    )
    .run(admin.user.id, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  for (const name of ["rice soup", "ric_", "%", "soup", "!rice"])
    assert.deepEqual(await search(admin, name), []);
  assert.deepEqual(await search(member, "rice"), [
    match("food", 3, "Example brown rice", "1 cup"),
    cached,
  ]);
  for (const name of ["Rice example", "Long rice example"]) {
    food.run(admin.user.id, name, null, null);
    cache.run(name, name);
  }
  const ranked = { name: "search_foods", arguments: { name: "rice EXAMPLE" } };
  assert.deepEqual((await agent.callTool(ranked)).structuredContent, {
    foods: [
      match("food", 4, "Rice example", null),
      match("food", 5, "Long rice example", null),
      jasmine,
      match("source_food", 3, "Rice example", null),
      match("source_food", 4, "Long rice example", null),
      cached,
    ],
  });
});
