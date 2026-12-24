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
const wrap = (...variants: unknown[]) => menu([item("Wrap", variants)]);
const sized = (variant: string, toppings?: unknown[], info?: object) => ({
  ...option(variant, 1000, info),
  toppings,
});
const mayo = "No Mayo saves 250 kcal, half saves 125";

async function fixture(context: Parameters<typeof twoUsers>[0]) {
  const setup = await twoUsers(context, "fallback");
  const call = async (path: string, body?: unknown, person = setup.admin) => {
    const response = await person.request(`/api/restaurant-items${path}`, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const send = async (restaurant: unknown, person = setup.admin) => {
    const sent = await call("/import", { restaurants: [restaurant] }, person);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return [sent.body.toppings_saved, sent.body.toppings_skipped];
  };
  const lines = async (person = setup.admin) =>
    Object.fromEntries(
      (await call("", undefined, person)).body.rows.map(
        (row: { variant: string; savings_line: string | null }) => [
          row.variant,
          row.savings_line,
        ],
      ),
    );
  return { ...setup, call, send, lines };
}

test("picks name the two largest default savings of 50 kcal or more, without reordering", async (context) => {
  const { send, call } = await fixture(context);
  const plain = menu([
    item("Wrap", [option("", 1000, facts(900, 30))]),
    item("Bowl", [option("", 1000, facts(500, 40))]),
  ]);
  const picks = async () => (await call("/picks", {})).body.picks;
  await send(plain);
  const before = await picks();
  await send(
    menu([
      item("Wrap", [
        sized("", [
          topping("Oil", 50),
          topping("Sauce", 49),
          topping("Cheese", 400, { on_by_default: false }),
          topping("Mayo", 250),
          topping("Dressing", 100),
        ]),
      ]),
      item("Bowl", [sized("", [topping("Oil", 50), topping("Sauce", 49)])]),
    ]),
  );
  const after = await picks();
  const stored = (list: Record<string, unknown>[]) =>
    list.map(({ savings, savings_line, ...rest }) => rest);
  assert.deepEqual(stored(after), stored(before));
  assert.deepEqual(
    after.map((pick: { savings_line: string }) => pick.savings_line),
    [
      "No Oil saves 50 kcal, half saves 25",
      `${mayo}; No Dressing saves 100 kcal, half saves 50`,
    ],
  );
  assert.deepEqual(after[1].savings[0], {
    name: "Mayo",
    full_kcal: 250,
    half_kcal: 125,
  });
});

test("a list is kept, replaced and cleared per size and per person", async (context) => {
  const { send, lines, member } = await fixture(context);
  const both = (toppings?: unknown[]) =>
    wrap(sized("small", toppings), sized("large"));
  assert.deepEqual(await send(both([topping("Mayo", 250)])), [1, 0]);
  assert.deepEqual(await send(both()), [0, 0]);
  assert.deepEqual(await lines(), { small: mayo, large: null });
  assert.deepEqual(await lines(member), {});
  await send(both(), member);
  assert.deepEqual(await lines(member), { small: null, large: null });
  await send(both([]), member);
  assert.equal((await lines()).small, mayo);
  await send(both([topping("Oil", 120)]));
  assert.equal((await lines()).small, "No Oil saves 120 kcal, half saves 60");
  await send(both([]));
  assert.equal((await lines()).small, null);
});

test("a list needs a variant row, survives skipped nutrition and hides with a gone size", async (context) => {
  const { send, lines } = await fixture(context);
  const list = [topping("Mayo", 250)];
  const rowless = { variant: "large", toppings: list };
  assert.deepEqual(await send(wrap(rowless)), [0, 1]);
  assert.deepEqual(await send(wrap(rowless, sized("large"))), [1, 0]);
  const measured = facts(800, 40, { provenance: "measured" });
  await send(wrap(sized("large", undefined, measured)));
  assert.deepEqual(
    await send(wrap(sized("large", [topping("Oil", 90)], facts(700, 30)))),
    [1, 0],
  );
  await send(wrap(sized("small")));
  assert.deepEqual(await lines(), { small: null });
  await send(wrap(sized("large")));
  assert.equal((await lines()).large, "No Oil saves 90 kcal, half saves 45");
});

test("a bad topping list rejects the whole batch", async (context) => {
  const { call, database } = await fixture(context);
  const bad = [
    [topping("Mayo", 250), topping(" Mayo ", 90)],
    [topping("Mayo", 250, { provenance: "estimated" })],
    [topping("Mayo", -1)],
    [topping("Mayo", 250, { serving: " " })],
  ];
  for (const list of bad) {
    const sent = await call("/import", {
      restaurants: [wrap(sized("", list))],
    });
    assert.deepEqual(
      [sent.status, sent.body.error.code],
      [400, "invalid_batch"],
    );
    assert.match(JSON.stringify(sent.body), /variants\.0\.toppings\.\d\./);
  }
  const count = "SELECT count(*) AS total FROM restaurants";
  assert.deepEqual(database.prepare(count).get(), { total: 0 });
});
