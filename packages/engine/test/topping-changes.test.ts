import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { facts, item, menu, option } from "./support/menu.ts";
import { twoUsers } from "./support/two-users.ts";

const topping = (name: string, kcal: number, extra = {}) => ({
  name,
  serving: "1 portion",
  kcal,
  provenance: "published",
  source_note: "guide",
  on_by_default: true,
  ...extra,
});
const oil = topping("oil", 100, { protein_g: 0, carbs_g: 0, fat_g: 11 });
const mayo = topping("mayo", 200, { protein_g: 2, fat_g: 45 });
const extra = topping("cheese", 80, { on_by_default: false });
const full = { protein_g: 30, carbs_g: 50, fat_g: 40, fiber_g: 5 };
const wrap = (toppings: unknown[], info = {}) =>
  menu([
    item("Wrap", [
      {
        ...option(
          "",
          900,
          facts(600, 30, { ...full, kcal_low: 250, kcal_high: 700, ...info }),
        ),
        toppings,
      },
    ]),
  ]);

async function fixture(context: Parameters<typeof twoUsers>[0]) {
  const setup = await twoUsers(context, "fallback");
  const call = async (
    path: string,
    body?: unknown,
    { method = "POST", person = setup.admin } = {},
  ) => {
    const response = await person.request(`/api${path}`, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const send = async (restaurant: unknown) =>
    assert.equal(
      (await call("/restaurant-items/import", { restaurants: [restaurant] }))
        .status,
      200,
    );
  await send(wrap([oil, mayo, extra]));
  const { id: item_id } = setup.database
    .prepare("SELECT id FROM restaurant_items")
    .get() as { id: number };
  const promote = async () =>
    (await call("/restaurant-items/promote", { item_id, variant: "" })).body
      .food_id as number;
  const food_id = await promote();
  const log = (client_id: string, extra = {}, person = setup.admin) =>
    call("/intake", { client_id, food_id, servings: 2, ...extra }, { person });
  return { ...setup, call, send, promote, item_id, food_id, log };
}

const change = (name: string, amount = "none") => ({ name, amount });
const values = (entry: Record<string, unknown>) =>
  [
    "kcal",
    "kcal_low",
    "kcal_high",
    "protein_g",
    "carbs_g",
    "fat_g",
    "fiber_g",
  ].map((key) => entry[key]);

test("changed toppings lower the published values and survive a servings edit", async (context) => {
  const { log, call, send, promote, item_id, food_id, database } =
    await fixture(context);
  // A hand-edited saved food must not be the source of the changed numbers.
  database
    .prepare("UPDATE foods SET kcal = 650, protein_g = 99 WHERE id = ?")
    .run(food_id);
  const changes = {
    portion_note: "desk",
    topping_changes: [change("mayo"), change("oil", "half")],
  };
  const logged = await log("changed", changes);
  assert.equal(logged.status, 201, JSON.stringify(logged.body));
  const { entry } = logged.body;
  // Carbs stay whole because mayo lists none; the low bound and fat floor at zero.
  assert.deepEqual(values(entry), [700, 0, 900, 56, 100, 0, 10]);
  assert.deepEqual(
    [entry.portion_note, entry.provenance, entry.source, entry.kcal_basis],
    [
      "desk; no mayo, half oil; carbs not reduced: no value for mayo",
      "label",
      "menu",
      "menu",
    ],
  );
  assert.equal(entry.eating_out, 1);

  await send(wrap([topping("sauce", 90)], { kcal: 500 }));
  await promote();
  const edited = await call(
    `/intake/${entry.id}`,
    { servings: 1 },
    { method: "PATCH" },
  );
  assert.deepEqual(values(edited.body.entry), [350, 0, 450, 28, 50, 0, 5]);

  // An entry missing a macro would otherwise get a question.
  await send(wrap([oil], { carbs_g: undefined }));
  const partial = await log("partial", { topping_changes: [change("oil")] });
  assert.equal(partial.body.entry.carbs_g, null);
  const asked = await call("/questions/entry-nutrition", {
    entry_id: partial.body.entry.id,
  });
  assert.equal(asked.body.error.code, "entry_has_topping_changes");

  await call("/restaurant-items/measurement", {
    item_id,
    variant: "",
    kcal: 800,
    source_note: "scale",
  });
  const replay = await log("changed", changes);
  assert.deepEqual([replay.status, replay.body.entry.kcal], [200, 350]);

  await call(`/intake/${entry.id}`, undefined, { method: "DELETE" });
  assert.deepEqual(
    database
      .prepare("SELECT 1 FROM intake_topping_changes WHERE intake_id = ?")
      .all(entry.id),
    [],
  );
});

test("an unchanged pick logs the saved food and stores nothing extra", async (context) => {
  const { log, database } = await fixture(context);
  const plain = await log("plain");
  const empty = await log("empty", { topping_changes: [] });
  for (const { body } of [plain, empty]) {
    assert.deepEqual(values(body.entry), [1200, 500, 1400, 60, 100, 80, 10]);
    assert.equal(body.entry.portion_note, null);
  }
  assert.deepEqual(
    database.prepare("SELECT * FROM intake_topping_changes").all(),
    [],
  );
});

test("a topping change is refused without writing an entry", async (context) => {
  const { log, call, item_id, food_id, member, database } =
    await fixture(context);
  const refused = async (
    extra: object,
    code: string,
    person?: typeof member,
  ) => {
    const { body } = await log("refused", extra, person);
    assert.equal(body.error.code, code, JSON.stringify(body));
    return body.error.issues;
  };
  const one = (name: string) => ({ topping_changes: [change(name)] });
  assert.deepEqual(await refused(one("aioli"), "topping_unknown"), [
    "No topping called aioli on this item. It comes with: mayo, oil.",
  ]);
  await refused(one("cheese"), "topping_unknown");
  await refused(
    { topping_changes: [change("oil"), change("oil", "half")] },
    "topping_repeated",
  );
  await refused({ ...one("oil"), amount_estimated: true }, "invalid_request");
  await refused(one("oil"), "food_not_found", member);
  const food = await call("/intake", {
    client_id: "own",
    name: "Home soup",
    kcal: 100,
    serving_size: 1,
    serving_unit: "bowl",
  });
  await refused(
    { ...one("oil"), food_id: food.body.entry.food_id },
    "topping_food_unlinked",
  );
  await call("/restaurant-items/measurement", {
    item_id,
    variant: "",
    kcal: 800,
    source_note: "scale",
  });
  await refused({ ...one("oil"), food_id }, "topping_item_not_published");
  assert.deepEqual(
    database
      .prepare("SELECT 1 FROM intake_entries WHERE client_id = 'refused'")
      .all(),
    [],
  );
});
