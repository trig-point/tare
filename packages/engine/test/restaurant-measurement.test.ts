import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { facts, importer, item, menu, option } from "./support/menu.ts";
import { twoUsers } from "./support/two-users.ts";

async function fixture(context: Parameters<typeof twoUsers>[0]) {
  const setup = await twoUsers(context, "fallback");
  const rows = (sql: string, ...params: unknown[]) =>
    setup.database.prepare(sql).all(...params) as Record<string, unknown>[];
  const post = async (
    path: "measurement" | "promote",
    body: object,
    status = 200,
    person = setup.admin,
  ) => {
    const response = await person.request(`/api/restaurant-items/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  };
  const itemId = (name: string) =>
    rows("SELECT id FROM restaurant_items WHERE name = ?", name)[0]?.id;
  const variant = (item_id: unknown, name = "") =>
    rows(
      "SELECT * FROM restaurant_item_variants WHERE item_id = ? AND variant = ?",
      item_id,
      name,
    )[0];
  const food = (id: unknown) => rows("SELECT * FROM foods WHERE id = ?", id)[0];
  const count = (table: string) =>
    rows(`SELECT COUNT(*) AS total FROM ${table}`)[0]?.total;
  return {
    ...setup,
    send: importer(setup),
    post,
    rows,
    itemId,
    variant,
    food,
    count,
  };
}

const estimated = facts(500, 30, {
  provenance: "estimated",
  source_note: "guess",
});
const weighed = {
  kcal: 600,
  kcal_low: 550,
  kcal_high: 650,
  protein_g: 40,
  carbs_g: 50,
  fat_g: 20,
  source_note: "kitchen scale",
};

test("a measurement replaces an estimate, creates a missing variant and makes no food", async (context) => {
  const { send, post, itemId, variant, count } = await fixture(context);
  await send([menu([item("Bowl", [option("", 1000, estimated)])])]);
  const item_id = itemId("Bowl");
  const body = await post("measurement", { item_id, variant: "", ...weighed });
  assert.deepEqual(body, {
    item_id,
    variant: "",
    provenance: "measured",
    food_id: null,
  });
  assert.deepEqual(
    [variant(item_id)?.provenance, variant(item_id)?.price_cents],
    ["measured", 1000],
  );
  await post("measurement", { item_id, variant: " large ", ...weighed });
  assert.equal(variant(item_id, "large")?.provenance, "measured");
  assert.equal(count("foods"), 0);
});

test("promotion saves a measured or published variant as a linked eating-out food", async (context) => {
  const { send, post, itemId, rows } = await fixture(context);
  await send([
    menu([
      item("Bowl", [option("", 1000, estimated)]),
      item("Soup", [
        option("", 500, facts(300, 12, { source_note: "menu page" })),
      ]),
    ]),
  ]);
  const bowl = itemId("Bowl");
  await post("measurement", { item_id: bowl, variant: "", ...weighed });
  const made = await post("promote", { item_id: bowl, variant: "" }, 201);
  assert.equal(made.created, true);
  assert.deepEqual(
    rows(
      `SELECT name, restaurant, serving_size, serving_unit, provenance, source, kcal, kcal_low,
        kcal_high, protein_g, carbs_g, fat_g, fiber_g, source_food_id FROM foods WHERE id = ?`,
      made.food_id,
    ),
    [
      {
        name: "Bowl",
        restaurant: "Diner",
        serving_size: 1,
        serving_unit: "order",
        provenance: "label",
        source: "kitchen scale",
        kcal: 600,
        kcal_low: 550,
        kcal_high: 650,
        protein_g: 40,
        carbs_g: 50,
        fat_g: 20,
        fiber_g: null,
        source_food_id: null,
      },
    ],
  );
  assert.deepEqual(
    rows("SELECT item_id, variant, food_id FROM restaurant_variant_foods"),
    [{ item_id: bowl, variant: "", food_id: made.food_id }],
  );
  const soup = await post(
    "promote",
    { item_id: itemId("Soup"), variant: "" },
    201,
  );
  assert.equal(
    rows("SELECT source FROM foods WHERE id = ?", soup.food_id)[0]?.source,
    "menu page",
  );
});

test("estimated, price-only and absent variants are refused without writes", async (context) => {
  const { send, post, itemId, count } = await fixture(context);
  await send([
    menu([
      item("Guess", [option("", 900, estimated)]),
      item("Priced", [option("", 900)]),
    ]),
  ]);
  for (const [name, variant, reason] of [
    ["Guess", "", "estimated"],
    ["Priced", "", "no nutrition"],
    ["Priced", "large", "not found"],
  ] as const) {
    const body = await post("promote", { item_id: itemId(name), variant }, 409);
    assert.equal(body.error.code, "variant_not_promotable");
    assert.deepEqual(body.error.issues, [`variant: ${reason}`]);
  }
  assert.deepEqual([count("foods"), count("restaurant_variant_foods")], [0, 0]);
});

test("each size has its own food and promoting again updates it", async (context) => {
  const { send, post, itemId, food, count } = await fixture(context);
  const full = (kcal: number) => facts(kcal, 30, { fat_g: 10 });
  await send([
    menu([
      item("Wrap", [
        option("small", 800, full(400)),
        option("large", 1100, full(700)),
      ]),
    ]),
  ]);
  const item_id = itemId("Wrap");
  const small = await post("promote", { item_id, variant: "small" }, 201);
  const large = await post("promote", { item_id, variant: "large" }, 201);
  assert.equal(food(large.food_id)?.name, "Wrap (large)");
  const [smallBefore, foods] = [{ ...food(small.food_id) }, count("foods")];
  const body = await post("measurement", {
    item_id,
    variant: "large",
    kcal: 650,
    protein_g: 35,
    source_note: "kitchen scale",
  });
  assert.equal(body.food_id, large.food_id);
  const again = await post("promote", { item_id, variant: "large" });
  assert.deepEqual(again, { food_id: large.food_id, created: false });
  assert.deepEqual(
    [food(large.food_id)?.kcal, food(large.food_id)?.fat_g],
    [650, null],
  );
  assert.deepEqual({ ...food(small.food_id) }, smallBefore);
  assert.equal(count("foods"), foods);
});

test("another user cannot record or promote, and a link cannot cross users", async (context) => {
  const { send, post, itemId, variant, count, member, admin, database } =
    await fixture(context);
  await send([menu([item("Bowl", [option("", 1000, estimated)])])]);
  const item_id = itemId("Bowl");
  const before = { ...variant(item_id) };
  await post("measurement", { item_id, variant: "", ...weighed }, 404, member);
  await post("promote", { item_id, variant: "" }, 404, member);
  assert.deepEqual({ ...variant(item_id) }, before);
  assert.equal(count("restaurant_variant_foods"), 0);

  const makeFood = (user_id: number) =>
    database
      .prepare(
        "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance) VALUES (?, 'Plain', 1, 'each', 100, 'estimated')",
      )
      .run(user_id).lastInsertRowid;
  const link = (food_id: number | bigint) =>
    database
      .prepare(
        "INSERT INTO restaurant_variant_foods (user_id, item_id, variant, food_id) VALUES (?, ?, '', ?)",
      )
      .run(admin.user.id, item_id, food_id);
  link(makeFood(admin.user.id));
  database.prepare("DELETE FROM restaurant_variant_foods").run();
  assert.throws(() => link(makeFood(member.user.id)), /FOREIGN KEY/);
});
