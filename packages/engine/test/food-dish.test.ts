import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

const sent = {
  place: "example diner",
  dish: "Example noodles",
  low: null as number | null,
  high: null as number | null,
  ate: 1 as number | null,
  of: 2 as number | null,
};
const macros = { protein_g: 20, carbs_g: 30, fat_g: 10, fiber_g: null };
/** Unlike the estimate's, so a mix-up of the two records shows. */
const menuMacros = [1, 2, 3];

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const harness = await twoUsers(context, "fallback");
  const save = (
    provenance: "estimated" | "label",
    low: number | null,
    high: number | null,
    kcal: number | null = 500,
  ) =>
    harness.database
      .prepare(
        "INSERT INTO foods (user_id, name, restaurant, serving_size, serving_unit, provenance, kcal, kcal_low, kcal_high, protein_g, carbs_g, fat_g) VALUES (?, ?, 'Example Diner', 1, 'dish', ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        harness.admin.user.id,
        sent.dish,
        provenance,
        kcal,
        low,
        high,
        ...(provenance === "label"
          ? menuMacros
          : [macros.protein_g, macros.carbs_g, macros.fat_g]),
      );
  const read = async (dish: object = {}, person = harness.admin) => {
    const response = await json(person, "/api/food/agent/rows", {
      rows: Array.from({ length: 12 }, () => ({
        words: "noodles",
        reference: null,
        servings: null,
        dish: { ...sent, ...dish },
      })),
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.rows[0].dish;
  };
  return { ...harness, save, read };
}

test("a saved estimate fills a blank range, and a typed one is kept", async (context) => {
  const { save, read, member } = await setup(context);
  save("estimated", 400.5, 600);
  // Newer and without bounds: a sent range replaces it, but it cannot be reused.
  save("estimated", null, null);
  const blank = await read();
  assert.deepEqual(
    [blank.origin, blank.low, blank.high, blank.saved, blank.overwrite],
    ["saved", 400.5, 600, { low: 400.5, high: 600 }, macros],
  );
  const typed = await read({ low: 100, high: null });
  assert.deepEqual([typed.origin, typed.low, typed.high], ["typed", 100, null]);
  const theirs = await read({}, member);
  assert.deepEqual(
    [theirs.origin, theirs.low, theirs.saved, theirs.overwrite],
    [null, null, null, null],
  );
});

test("published calories replace a typed range; unknown ones leave it", async (context) => {
  const { save, read } = await setup(context);
  save("label", null, null, null);
  const unknown = await read({ low: 100, high: 200 });
  assert.deepEqual(
    [unknown.origin, unknown.published, unknown.low, unknown.overwrite],
    ["published", { kcal: null }, 100, null],
  );
  save("label", null, null, 700);
  const known = await read({ low: 100, high: 200 });
  assert.deepEqual(
    [known.origin, known.published, known.low, known.high],
    ["published", { kcal: 700 }, null, null],
  );
});

test("a saved or published dish replaces a guess", async (context) => {
  const { save, read } = await setup(context);
  const guess = { low: 100, high: 200, guess: true };
  const alone = await read(guess);
  assert.deepEqual([alone.origin, alone.low], ["guess", 100]);
  save("estimated", 400, 600);
  const saved = await read(guess);
  assert.deepEqual([saved.origin, saved.low], ["saved", 400]);
  save("label", null, null, null);
  save("label", null, null, 700);
  const published = await read(guess);
  assert.deepEqual([published.origin, published.low], ["published", null]);
});

test("a bad value is blanked instead of refusing the rows", async (context) => {
  const { read } = await setup(context);
  const bad = await read({
    place: "x".repeat(121),
    low: 900,
    high: 100,
    ate: 3,
    of: 2,
  });
  assert.deepEqual(bad, {
    place: null,
    dish: sent.dish,
    low: null,
    high: null,
    ate: null,
    of: null,
    origin: null,
    published: null,
    saved: null,
    overwrite: null,
  });
  const fraction = await read({ low: 1.5, high: 10_001 });
  assert.deepEqual([fraction.low, fraction.high], [null, null]);
});

test("the rows promise what the write then logs", async (context) => {
  const { save, read, admin } = await setup(context);
  const write = async (client_id: string) => {
    const response = await json(admin, "/api/intake/meal-parts", {
      client_id,
      restaurant: sent.place,
      parts: [{ dish: sent.dish, ate: 1, of: 2 }],
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const [entry] = response.body.entries;
    return [entry.kcal, entry.kcal_low, entry.kcal_high, entry.protein_g];
  };
  save("estimated", 600, 1000, 800);
  save("label", null, null, null);
  const estimate = await read({ low: 100, high: 200 });
  assert.deepEqual(
    [estimate.published, estimate.overwrite, estimate.origin],
    [null, null, "saved"],
  );
  assert.deepEqual([estimate.low, estimate.high], [600, 1000]);
  assert.deepEqual(await write("estimate"), [400, 300, 500, 10]);
  // A published dish with known calories beside one with none: the known one is logged.
  save("label", null, null, 700);
  save("label", null, null, null);
  const known = await read();
  assert.deepEqual(
    [known.published, known.saved, known.low],
    [{ kcal: 700 }, null, null],
  );
  assert.deepEqual(await write("published"), [350, null, null, 0.5]);
});
