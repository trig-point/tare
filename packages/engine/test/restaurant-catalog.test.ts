import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { facts, importer, item, menu, option } from "./support/menu.ts";
import { twoUsers } from "./support/two-users.ts";

const rounded = (value: unknown) =>
  typeof value === "number" ? Math.round(value * 100) / 100 : null;

async function fixture(context: Parameters<typeof twoUsers>[0]) {
  const setup = await twoUsers(context, "fallback");
  const read = async (person = setup.admin) => {
    const response = await person.request("/api/restaurant-items");
    assert.equal(response.status, 200);
    return await response.json();
  };
  return { ...setup, send: importer(setup), read };
}

test("lists live variants with scores, base-price marks, estimate fields and distances", async (context) => {
  const { send, read } = await fixture(context);
  const guess = facts(500, 30, {
    provenance: "estimated",
    kcal_low: 420,
    kcal_high: 560,
  });
  const grill = (...extra: unknown[]) =>
    menu(
      [
        item("Chicken bowl", [option("", 1000, facts(600, 45))]),
        item("Wrap", [
          option("", 900, guess),
          option("large", undefined, facts(700, 50)),
        ]),
        item("Side", []),
        ...extra,
      ],
      "Example Grill",
      { home: 1.5 },
    );
  const shake = (...extra: unknown[]) =>
    item("Shake", [option("small", 500, facts(300, 10)), ...extra]);
  const old = item("Old item", [option("", 500, facts(400, 20))]);
  await send([grill(old, shake(option("large", 700, facts(500, 12))))]);
  await send([grill(shake())]);
  const { rows, distances } = await read();
  assert.deepEqual(
    rows.map((row: Record<string, unknown>) => [
      row.item,
      row.variant,
      row.price_cents,
      row.uses_base_price,
      rounded(row.value_score),
      rounded(row.protein_per_dollar),
      rounded(row.protein_per_100_kcal),
      row.label,
      row.kcal_low,
    ]),
    [
      ["Chicken bowl", "", 1000, false, 33.75, 4.5, 7.5, null, null],
      ["Shake", "small", 500, false, 6.67, 2, 3.33, null, null],
      ["Side", "", null, false, null, null, null, null, null],
      ["Wrap", "", 900, false, 20, 3.33, 6, "Estimate, worth testing", 420],
      ["Wrap", "large", 900, true, 39.68, 5.56, 7.14, null, null],
    ],
  );
  assert.deepEqual(
    distances.map(({ place, miles }: Record<string, unknown>) => [
      place,
      miles,
    ]),
    [["home", 1.5]],
  );
});

test("near-equal scores keep full precision so the table can order them", async (context) => {
  const { send, read } = await fixture(context);
  const wrap = (name: string, cents: number) =>
    item(name, [option("", cents, facts(900, 30))]);
  await send([menu([wrap("Dearer", 1500), wrap("Cheaper", 1499)])]);
  const [cheaper, dearer] = (await read()).rows;
  assert.ok(cheaper.protein_per_dollar > dearer.protein_per_dollar);
  assert.ok(cheaper.value_score > dearer.value_score);
});

test("each user sees only their own rows and distances", async (context) => {
  const { send, read, member } = await fixture(context);
  const bowl = item("Bowl", [option("", 1000, facts(500, 40))]);
  await send([menu([bowl], "Example Grill", { home: 1 })]);
  assert.deepEqual(await read(member), { rows: [], distances: [] });
});
