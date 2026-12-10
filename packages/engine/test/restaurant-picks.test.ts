import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

type Pick = {
  item: string;
  variant: string;
  price_cents: number | null;
  uses_base_price: boolean;
  protein_g: number | null;
  score: number | null;
  miles: number | null;
  provenance: string | null;
  label: string | null;
};
type Facts = { kcal: number; protein_g?: number; provenance?: string };

function option(variant: string, price_cents?: number, facts?: Facts) {
  const nutrition = facts && {
    provenance: "published",
    source_note: "menu",
    ...facts,
  };
  return { variant, price_cents, nutrition };
}
function item(name: string, variants: unknown[], category = "Bowls") {
  return { source_id: name, name, category, variants };
}
function bowl(name: string, protein_g: number, kcal: number, dollars: number) {
  return item(name, [option("", dollars * 100, { kcal, protein_g })]);
}
function menu(items: unknown[], name = "Example Diner", distances = {}) {
  const places = Object.entries(distances).map(([place, miles]) => ({
    place,
    miles,
  }));
  return {
    source: "example-source",
    source_id: name,
    name,
    distances: places,
    complete: true,
    items,
  };
}

async function fixture(
  context: Parameters<typeof twoUsers>[0],
  overrides: Parameters<typeof twoUsers>[2] = {},
) {
  const setup = await twoUsers(context, "fallback", overrides);
  type Person = typeof setup.admin;
  const send = async (restaurants: unknown[], person: Person = setup.admin) => {
    const response = await person.request("/api/restaurant-items/import", {
      method: "POST",
      body: JSON.stringify({ restaurants }),
    });
    assert.equal(response.status, 200);
  };
  const ask = async (
    filters: Record<string, unknown> = {},
    person: Person = setup.admin,
    status = 200,
  ) => {
    const response = await person.request("/api/restaurant-items/picks", {
      method: "POST",
      body: JSON.stringify(filters),
    });
    assert.equal(response.status, status);
    return (await response.json()) as {
      catalog_empty: boolean;
      message: string | null;
      picks: Pick[];
    };
  };
  const names = async (filters = {}) =>
    (await ask(filters)).picks.map((found) => found.item);
  return { ...setup, send, ask, names };
}

test("lean and cheap beats either alone, and price breaks a tie", async (context) => {
  const { send, names } = await fixture(context);
  await send([
    menu([
      bowl("Giant sub", 60, 1500, 9),
      bowl("Lean bowl", 60, 500, 12),
      bowl("Cheap bowl", 50, 500, 10),
      bowl("Pricey bowl", 50, 500, 15),
    ]),
  ]);
  assert.deepEqual(await names(), [
    "Lean bowl",
    "Cheap bowl",
    "Pricey bowl",
    "Giant sub",
  ]);
});

test("filters keep matching live items, best first, with provenance", async (context) => {
  const { send, ask, names } = await fixture(context);
  const guess = { kcal: 500, protein_g: 42, provenance: "estimated" };
  await send([
    menu(
      [
        bowl("Chicken bowl", 45, 600, 10),
        bowl("Steak bowl", 50, 700, 14),
        bowl("Salad", 20, 300, 8),
        item("Wrap", [option("", 900, guess)], "Wraps"),
      ],
      "Near Diner",
      { home: 1.5, office: 6 },
    ),
    menu([bowl("Far bowl", 60, 500, 9)], "Far Diner", { home: 4 }),
    menu([bowl("Unplaced bowl", 60, 500, 9)], "Unplaced Diner"),
  ]);
  const near = await ask({ place: "home", max_miles: 2, min_protein_g: 40 });
  assert.deepEqual(
    near.picks.map((found) => [found.item, found.miles, found.provenance]),
    [
      ["Wrap", 1.5, "estimated"],
      ["Chicken bowl", 1.5, "published"],
      ["Steak bowl", 1.5, "published"],
    ],
  );
  assert.match(near.picks[0]?.label ?? "", /worth testing/);
  assert.equal(near.picks[1]?.label, null);
  assert.deepEqual(await names({ max_kcal: 600, text: "BOWL" }), [
    "Far bowl",
    "Unplaced bowl",
    "Chicken bowl",
    "Salad",
  ]);
  assert.deepEqual(await names({ text: "wraps" }), ["Wrap"]);
  assert.deepEqual(await names({ text: "b_wl%" }), []);
});

test("limit defaults to 20 and is capped at 100", async (context) => {
  const { send, ask } = await fixture(context);
  const items = Array.from({ length: 25 }, (_, index) =>
    bowl(`Bowl ${index}`, 30, 500, 10),
  );
  await send([menu(items)]);
  assert.equal((await ask()).picks.length, 20);
  assert.equal((await ask({ limit: 100 })).picks.length, 25);
  for (const bad of [{ limit: 101 }, { limit: 0 }, { max_miles: 2 }])
    await ask(bad, undefined, 400);
});

test("an empty catalog is distinct from no matches", async (context) => {
  const { send, ask } = await fixture(context);
  assert.deepEqual(await ask(), {
    catalog_empty: true,
    message: "No restaurant items yet",
    picks: [],
  });
  await send([menu([bowl("Bowl", 40, 500, 10)])]);
  const none = await ask({ min_protein_g: 500 });
  assert.deepEqual(
    [none.catalog_empty, none.message],
    [false, "No matching items"],
  );
  await send([menu([])]);
  assert.equal((await ask()).catalog_empty, false);
});

test("a variant without a price uses the base price and says so", async (context) => {
  const { send, ask } = await fixture(context);
  await send([
    menu([
      item("Bowl", [
        option("", 1000),
        option("small", undefined, { kcal: 400, protein_g: 40 }),
        option("large", 1500, { kcal: 700, protein_g: 60 }),
      ]),
    ]),
  ]);
  const { picks } = await ask({ min_protein_g: 1 });
  assert.deepEqual(
    picks.map((found) => [
      found.variant,
      found.price_cents,
      found.uses_base_price,
    ]),
    [
      ["small", 1000, true],
      ["large", 1500, false],
    ],
  );
});

test("gone items and gone variants never appear", async (context) => {
  const { send, names, ask, database } = await fixture(context);
  const facts = { kcal: 400, protein_g: 40 };
  const menuWith = (...sizes: string[]) =>
    menu([
      item("Bowl", [
        option("", 1000),
        ...sizes.map((size) => option(size, undefined, facts)),
      ]),
      item("Wrap", [option("", 1000, facts)], "Wraps"),
    ]);
  await send([menuWith("small", "large")]);
  assert.equal((await ask()).picks.length, 4);
  await send([menuWith("small")]);
  assert.equal((await ask()).picks.length, 3);
  // Imports mark a base variant gone only with its item, so set that state directly.
  database
    .prepare(
      "UPDATE restaurant_item_variants SET gone_at = '2026-01-01T00:00:00.000Z' WHERE variant = ''",
    )
    .run();
  const bowls = (await ask({ text: "bowl" })).picks;
  assert.deepEqual(
    bowls.map((found) => [found.variant, found.price_cents]),
    [["small", null]],
  );
  await send([menu([bowl("Wrap", 40, 500, 10)])]);
  assert.deepEqual(await names(), ["Wrap"]);
});

test("missing values give no score and sort last, zero protein scores zero", async (context) => {
  const { send, ask } = await fixture(context);
  await send([
    menu([
      bowl("Scored", 40, 500, 10),
      bowl("No protein", 0, 500, 10),
      bowl("Zero kcal", 40, 0, 10),
      bowl("Free", 40, 500, 0),
      item("No facts", [option("", 1000)]),
      item("Bare", []),
      item("No price", [option("", undefined, { kcal: 500, protein_g: 40 })]),
      item("No protein listed", [option("", 1000, { kcal: 500 })]),
    ]),
  ]);
  assert.deepEqual(
    (await ask()).picks.map((found) => [found.item, found.score]),
    [
      ["Scored", 32],
      ["No protein", 0],
      ["Bare", null],
      ["Free", null],
      ["No facts", null],
      ["No price", null],
      ["No protein listed", null],
      ["Zero kcal", null],
    ],
  );
});

test("each user sees only their own picks, and an empty catalog stays empty", async (context) => {
  const { send, ask, admin, member } = await fixture(context);
  await send([menu([bowl("Bowl", 40, 500, 10)])]);
  assert.equal((await ask({}, member)).catalog_empty, true);
  await send([menu([bowl("Bowl", 50, 500, 10)])], member);
  for (const [person, protein] of [
    [admin, 40],
    [member, 50],
  ] as const)
    assert.deepEqual(
      (await ask({}, person)).picks.map((found) => found.protein_g),
      [protein],
    );
});

test("an unauthenticated request is rejected", async (context) => {
  const { app } = await fixture(context);
  const response = await app.request("/api/restaurant-items/picks", {
    method: "POST",
    headers: { "X-Requested-With": "XMLHttpRequest" },
    body: "{}",
  });
  assert.equal(response.status, 401);
});

test("a picks call does not refresh Home Assistant, an import does", async (context) => {
  const calls: string[] = [];
  const { send, ask } = await fixture(context, {
    homeAssistant: { refreshAll: () => calls.push("refresh") },
  });
  const setupCalls = calls.length;
  await send([menu([bowl("Bowl", 40, 500, 10)])]);
  assert.equal(calls.length, setupCalls + 1);
  await ask();
  assert.equal(calls.length, setupCalls + 1);
});
