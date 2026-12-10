import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

type Facts = Record<string, number | string>;
type CatalogRow = {
  restaurant_id: number;
  restaurant: string;
  item: string;
  variant: string;
  price_cents: number | null;
  uses_base_price: boolean;
  kcal: number | null;
  kcal_low: number | null;
  protein_per_100_kcal: number | null;
  protein_per_dollar: number | null;
  value_score: number | null;
  provenance: string | null;
  label: string | null;
};

const published = (kcal: number, protein_g: number): Facts => ({
  kcal,
  protein_g,
  provenance: "published",
  source_note: "menu",
});
const option = (variant: string, price_cents?: number, facts?: Facts) => ({
  variant,
  price_cents,
  nutrition: facts,
});
const item = (name: string, variants: unknown[]) => ({
  source_id: name,
  name,
  variants,
});
const menu = (name: string, items: unknown[], home?: number) => ({
  source: "example-source",
  source_id: name,
  name,
  distances: home === undefined ? [] : [{ place: "home", miles: home }],
  complete: true,
  items,
});

async function fixture(context: Parameters<typeof twoUsers>[0]) {
  const setup = await twoUsers(context, "fallback");
  type Person = typeof setup.admin;
  const send = async (restaurants: unknown[], person: Person = setup.admin) => {
    const response = await person.request("/api/restaurant-items/import", {
      method: "POST",
      body: JSON.stringify({ restaurants }),
    });
    assert.equal(response.status, 200);
  };
  const read = async (person: Person = setup.admin) => {
    const response = await person.request("/api/restaurant-items");
    assert.equal(response.status, 200);
    return (await response.json()) as {
      rows: CatalogRow[];
      distances: { restaurant_id: number; place: string; miles: number }[];
    };
  };
  return { ...setup, send, read };
}

test("lists live variants with scores, base-price marks and distances", async (context) => {
  const { send, read } = await fixture(context);
  const estimate = {
    kcal: 500,
    kcal_low: 420,
    kcal_high: 560,
    protein_g: 30,
    provenance: "estimated",
    source_note: "guess",
  };
  const grill = (...extra: unknown[]) =>
    menu(
      "Example Grill",
      [
        item("Chicken bowl", [option("", 1000, published(600, 45))]),
        item("Wrap", [
          option("", 900, estimate),
          option("large", undefined, published(700, 50)),
        ]),
        item("Side", []),
        ...extra,
      ],
      1.5,
    );
  await send([
    grill(
      item("Old item", [option("", 500, published(400, 20))]),
      item("Shake", [
        option("small", 500, published(300, 10)),
        option("large", 700, published(500, 12)),
      ]),
    ),
    menu("Sample Noodles", [
      item("Pho", [option("", 1200, published(450, 40))]),
    ]),
  ]);
  await send([
    grill(item("Shake", [option("small", 500, published(300, 10))])),
  ]);
  const { rows, distances } = await read();
  assert.deepEqual(
    rows.map((row) => [
      row.restaurant,
      row.item,
      row.variant,
      row.price_cents,
      row.uses_base_price,
      row.value_score === null ? null : Math.round(row.value_score * 100) / 100,
    ]),
    [
      ["Example Grill", "Chicken bowl", "", 1000, false, 33.75],
      ["Example Grill", "Shake", "small", 500, false, 6.67],
      ["Example Grill", "Side", "", null, false, null],
      ["Example Grill", "Wrap", "", 900, false, 20],
      ["Example Grill", "Wrap", "large", 900, true, 39.68],
      ["Sample Noodles", "Pho", "", 1200, false, 29.63],
    ],
  );
  const wrap = rows[3];
  assert.deepEqual(
    [
      wrap?.provenance,
      wrap?.label,
      wrap?.kcal_low,
      Math.round((wrap?.protein_per_dollar ?? 0) * 100) / 100,
    ],
    ["estimated", "Estimate, worth testing", 420, 3.33],
  );
  assert.equal(rows[0]?.label, null);
  assert.deepEqual(
    distances.map(({ restaurant_id, place, miles }) => [
      restaurant_id === rows[0]?.restaurant_id,
      place,
      miles,
    ]),
    [[true, "home", 1.5]],
  );
});

test("near-equal scores keep full precision so the table can order them", async (context) => {
  const { send, read } = await fixture(context);
  const wrap = (name: string, cents: number) =>
    item(name, [option("", cents, published(900, 30))]);
  await send([
    menu("Example Grill", [wrap("Dearer", 1500), wrap("Cheaper", 1499)]),
  ]);
  const [cheaper, dearer] = (await read()).rows;
  assert.ok(
    (cheaper?.protein_per_dollar ?? 0) > (dearer?.protein_per_dollar ?? 0),
  );
  assert.ok((cheaper?.value_score ?? 0) > (dearer?.value_score ?? 0));
});

test("each user sees only their own rows, and an empty catalog stays empty", async (context) => {
  const { send, read, member } = await fixture(context);
  const bowl = (protein_g: number) =>
    menu("Example Grill", [
      item("Bowl", [option("", 1000, published(500, protein_g))]),
    ]);
  await send([bowl(40)]);
  assert.deepEqual(await read(member), { rows: [], distances: [] });
  await send([bowl(50)], member);
  const [own] = (await read()).rows;
  const [theirs] = (await read(member)).rows;
  assert.deepEqual(
    [own?.protein_per_100_kcal, theirs?.protein_per_100_kcal],
    [8, 10],
  );
});

test("an unauthenticated request is rejected", async (context) => {
  const { app } = await fixture(context);
  assert.equal((await app.request("/api/restaurant-items")).status, 401);
});
