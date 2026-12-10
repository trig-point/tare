import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { bowl, facts, importer, item, menu, option } from "./support/menu.ts";
import { twoUsers } from "./support/two-users.ts";

async function fixture(
  context: Parameters<typeof twoUsers>[0],
  overrides: Parameters<typeof twoUsers>[2] = {},
) {
  const setup = await twoUsers(context, "fallback", overrides);
  const ask = async (filters = {}, person = setup.admin, status = 200) => {
    const response = await person.request("/api/restaurant-items/picks", {
      method: "POST",
      body: JSON.stringify(filters),
    });
    assert.equal(response.status, status);
    return await response.json();
  };
  const picks = async (filters = {}) => (await ask(filters)).picks;
  return { ...setup, send: importer(setup), ask, picks };
}

test("ranks by value with unscored last, and filters", async (context) => {
  const { send, picks, database } = await fixture(context);
  const guess = facts(500, 42, { provenance: "estimated" });
  await send([
    menu(
      [
        bowl("Chicken bowl", 45, 600, 10),
        bowl("Steak bowl", 50, 700, 14),
        item("Wrap", [option("", 900, guess)], "Wraps"),
      ],
      "Near Diner",
      { home: 1.5, office: 6 },
    ),
    menu([bowl("Far bowl", 60, 500, 9)], "Far Diner", { home: 4 }),
    menu(
      [
        bowl("Unplaced bowl", 60, 500, 9),
        bowl("Zero protein", 0, 500, 10),
        bowl("Zero kcal", 40, 0, 10),
        bowl("Free", 40, 500, 0),
        item("Bare", []),
      ],
      "Unplaced Diner",
    ),
  ]);
  const rows = (found: Record<string, unknown>[], ...keys: string[]) =>
    found.map((pick) => keys.map((key) => pick[key]));
  assert.deepEqual(rows(await picks(), "item", "score"), [
    ["Far bowl", 80],
    ["Unplaced bowl", 80],
    ["Wrap", 39.2],
    ["Chicken bowl", 33.75],
    ["Steak bowl", 25.51],
    ["Zero protein", 0],
    ["Bare", null],
    ["Free", null],
    ["Zero kcal", null],
  ]);
  const near = { place: "home", max_miles: 2, min_protein_g: 44 };
  assert.deepEqual(rows(await picks(near), "item", "miles"), [
    ["Chicken bowl", 1.5],
    ["Steak bowl", 1.5],
  ]);
  assert.deepEqual(rows(await picks({ max_kcal: 600, text: "BOWL" }), "item"), [
    ["Far bowl"],
    ["Unplaced bowl"],
    ["Chicken bowl"],
  ]);
  assert.deepEqual(
    rows(await picks({ text: "wraps" }), "item", "provenance", "label"),
    [["Wrap", "estimated", "Estimate, worth testing"]],
  );
  assert.deepEqual(await picks({ text: "b_wl%" }), []);
  const [wrap] = await picks({ text: "wraps" });
  assert.equal(
    wrap.item_id,
    (
      database
        .prepare("SELECT id FROM restaurant_items WHERE name = 'Wrap'")
        .get() as { id: number }
    ).id,
  );
});

test("limit defaults to 20, is capped at 100, and max_miles needs a place", async (context) => {
  const { send, ask } = await fixture(context);
  await send([
    menu(Array.from({ length: 25 }, (_, n) => bowl(`B${n}`, 30, 500, 10))),
  ]);
  assert.equal((await ask()).picks.length, 20);
  assert.equal((await ask({ limit: 100 })).picks.length, 25);
  for (const bad of [{ limit: 101 }, { limit: 0 }, { max_miles: 2 }])
    await ask(bad, undefined, 400);
});

test("an empty catalog differs from no matches, and picks are per user", async (context) => {
  const refreshes: string[] = [];
  const { send, ask, member } = await fixture(context, {
    homeAssistant: { refreshAll: () => refreshes.push("refresh") },
  });
  refreshes.length = 0;
  const state = async (filters = {}) => {
    const { catalog_empty, message } = await ask(filters);
    return [catalog_empty, message];
  };
  assert.deepEqual(await state(), [true, "No restaurant items yet"]);
  assert.equal(refreshes.length, 0);
  await send([menu([bowl("Bowl", 40, 500, 10)])]);
  assert.equal(refreshes.length, 1);
  assert.equal((await ask({}, member)).catalog_empty, true);
  assert.deepEqual(await state({ min_protein_g: 500 }), [
    false,
    "No matching items",
  ]);
  assert.equal(refreshes.length, 1);
  await send([menu([])]);
  assert.equal((await ask()).catalog_empty, false);
});

test("a variant without a price uses the live base price; gone rows never appear", async (context) => {
  const { send, picks, database } = await fixture(context);
  const listing = async () =>
    (await picks({ min_protein_g: 1 }))
      .map((pick: Record<string, unknown>) => [
        pick.item,
        pick.variant,
        pick.price_cents,
        pick.uses_base_price,
      ])
      .sort((left: unknown[], right: unknown[]) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      );
  const small = option("small", undefined, facts(400, 40));
  const large = option("large", 1500, facts(700, 60));
  const wrap = item("Wrap", [option("", 1000, facts(400, 40))]);
  await send([menu([item("Bowl", [option("", 1000), small, large]), wrap])]);
  assert.deepEqual(await listing(), [
    ["Bowl", "large", 1500, false],
    ["Bowl", "small", 1000, true],
    ["Wrap", "", 1000, false],
  ]);
  await send([menu([item("Bowl", [option("", 1000), small])])]);
  assert.deepEqual(await listing(), [["Bowl", "small", 1000, true]]);
  database
    .prepare(
      "UPDATE restaurant_item_variants SET gone_at = '2026-01-01T00:00:00.000Z' WHERE variant = ''",
    )
    .run();
  assert.deepEqual(await listing(), [["Bowl", "small", null, false]]);
});
