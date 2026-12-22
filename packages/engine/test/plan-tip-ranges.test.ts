import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import {
  call,
  lunchCart,
  type Requester,
  withIntents,
} from "./support/plan-orders.ts";
import { twoUsers } from "./support/two-users.ts";

const two = [
  { up_to_miles: 3, tip_cents: 450 },
  { up_to_miles: null, tip_cents: 700 },
];

const defaults = [
  { up_to_miles: 2, tip_cents: 400 },
  { up_to_miles: 4, tip_cents: 500 },
  { up_to_miles: null, tip_cents: 600 },
];

async function settingsFor(context: Parameters<typeof twoUsers>[0]) {
  const { admin, database } = await twoUsers(context, "fallback");
  await planDay(database, admin, "UTC");
  return { admin, database };
}
const save = (person: Requester, body: unknown) =>
  call(person, "POST", "/api/plan/settings", body);
const rangesOf = async (person: Requester) =>
  (await call(person, "GET", "/api/plan/settings")).body.settings.tip_ranges;

test("saved tip ranges read back, stay when omitted and are replaced as a whole", async (context) => {
  const { admin } = await settingsFor(context);
  assert.equal((await save(admin, { tip_ranges: two })).status, 200);
  assert.deepEqual(await rangesOf(admin), two);
  await save(admin, { keep_days: 5 });
  await call(admin, "POST", "/api/plan/settings/auto-order", {
    auto_order: true,
  });
  assert.equal((await call(admin, "POST", "/api/plan/weeks", {})).status, 201);
  assert.deepEqual(await rangesOf(admin), two);

  const one = [{ up_to_miles: null, tip_cents: 0 }];
  await save(admin, { tip_ranges: one });
  assert.deepEqual(await rangesOf(admin), one);
});

test("the default ranges apply with no settings row and with a row but no ranges", async (context) => {
  const { admin, database } = await settingsFor(context);
  assert.deepEqual(await rangesOf(admin), defaults);
  await save(admin, { keep_days: 5 });
  assert.deepEqual(await rangesOf(admin), defaults);
  assert.equal(
    database.prepare("SELECT count(*) FROM plan_tip_ranges").pluck().get(),
    0,
  );
});

test("a bad list of tip ranges is refused and changes nothing", async (context) => {
  const { admin } = await settingsFor(context);
  await save(admin, { tip_ranges: two });
  const farther = { up_to_miles: null, tip_cents: 500 };
  const upTo = (up_to_miles: number | null, tip_cents = 400) => ({
    up_to_miles,
    tip_cents,
  });
  const bad = {
    empty: [],
    seven: [...[1, 2, 3, 4, 5, 6].map((miles) => upTo(miles)), farther],
    "zero limit": [upTo(0), farther],
    "limit over 100": [upTo(100.5), farther],
    "limits not rising": [upTo(3), upTo(3), farther],
    "open range before the last": [upTo(null), farther],
    "closed last range": [upTo(3)],
    "negative tip": [upTo(null, -1)],
    "fraction of a cent": [upTo(null, 1.5)],
    "tip too large": [upTo(null, 1_000_001)],
  };
  for (const [name, tip_ranges] of Object.entries(bad)) {
    const refused = await save(admin, { keep_days: 6, tip_ranges });
    assert.deepEqual(
      [refused.status, refused.body],
      [400, { error: { code: "setting_out_of_range" } }],
      name,
    );
  }
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.equal(read.body.settings.keep_days, 4);
  assert.deepEqual(read.body.settings.tip_ranges, two);
});

const lunchTime = "2026-01-05T10:30:00.000Z";

test("a due order carries the ranges, and a cart keeps its distance and answer through a repeat", async (context) => {
  const { database, setNow, agent, admin, lunchId } =
    await withIntents(context);
  assert.equal((await save(admin, { tip_ranges: two })).status, 200);
  setNow(lunchTime);
  const due = async () => {
    const { orders } = (await agent("list_due_orders", {})) as unknown as {
      orders: {
        tip_ranges: unknown;
        cart: { distance_miles: number | null } | null;
      }[];
    };
    return orders[0];
  };
  assert.deepEqual((await due())?.tip_ranges, two);

  const report = (distance_miles?: number) =>
    agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(distance_miles === undefined ? {} : { distance_miles }),
    });
  await report(3.1);
  setNow("2026-01-01T00:00:20.000Z");
  const [question] = database
    .prepare("SELECT id FROM questions WHERE status = 'open'")
    .pluck()
    .all();
  const yes = await call(admin, "POST", "/api/questions/answer", {
    id: question,
    answer: { action: "yes" },
  });
  assert.equal(yes.status, 200);
  setNow(lunchTime);
  const repeated = await report(3.4);
  assert.deepEqual([repeated.state, repeated.changed], ["claimable", false]);
  assert.equal((await due())?.cart?.distance_miles, 3.1);
});

test("a cart_changed report stores its distance, and a later settings edit leaves the claimed tip alone", async (context) => {
  const { database, setNow, agent, admin, lunchId } =
    await withIntents(context);
  setNow(lunchTime);
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  database.exec("UPDATE plan_order_intents SET state = 'claimable'");
  const mutation_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const claim = async () => {
    const reply = await agent("claim_order", {
      intent_id: lunchId,
      mutation_id,
    });
    return (reply.claim as { cart: Record<string, unknown> }).cart;
  };
  const claimed = await claim();
  assert.deepEqual([claimed.tip_cents, claimed.distance_miles], [200, null]);
  setNow("2026-01-01T00:00:20.000Z");
  await save(admin, { tip_ranges: [{ up_to_miles: null, tip_cents: 900 }] });
  setNow(lunchTime);
  assert.equal((await claim()).tip_cents, 200);

  const changed = await agent("report_order_result", {
    intent_id: lunchId,
    mutation_id,
    result: {
      kind: "cart_changed",
      cart: lunchCart({ total_cents: 2200, distance_miles: 4.5 }),
    },
  });
  assert.equal(changed.applied, true);
  assert.equal(
    database
      .prepare(
        "SELECT distance_miles FROM plan_order_carts WHERE cleared_at IS NULL",
      )
      .pluck()
      .get(),
    4.5,
  );
});
