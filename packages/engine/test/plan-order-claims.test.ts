import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { remainingOnDay } from "../src/plan/order-budget.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  day,
  groceryCart,
  lunchCart,
  withIntents,
} from "./support/plan-orders.ts";

const firstClaim = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherClaim = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const laterClaim = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const lastClaim = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

type Setup = Awaited<ReturnType<typeof withIntents>>;
interface DueOrder {
  intent_id: number;
  status: string;
  cart: { total_cents: number } | null;
  last_failure: string | null;
}
interface ClaimReply {
  expired: boolean;
  window_end: string;
  result: { overage_cents: number | null } | null;
  resolution: unknown;
}

const placed = (total: number) => ({
  kind: "placed",
  total_cents: total,
  out_of_pocket_cents: 0,
  external_order_id: "example-order-1",
});
const stateOf = (database: Database, id: number) =>
  database
    .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
    .pluck()
    .get(id);
const setState = (database: Database, id: number, state: string) =>
  database
    .prepare(
      "UPDATE plan_order_intents SET state = @state, cancelled_at = CASE WHEN @state = 'cancelled' THEN '2026-01-05T11:00:00.000Z' END WHERE id = @id",
    )
    .run({ state, id });
interface ClaimColumns {
  result_kind: string | null;
  result_total_cents: number | null;
  result_out_of_pocket_cents: number | null;
  overage_cents: number | null;
  external_order_id: string | null;
  failure_reason: string | null;
}
const claims = (database: Database) =>
  database
    .prepare(
      "SELECT result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, failure_reason FROM plan_order_claims ORDER BY id",
    )
    .all() as ClaimColumns[];
const due = async (agent: Setup["agent"]) =>
  (await agent("list_due_orders", {})).orders as DueOrder[];

/** Reports a cart and leaves the intent claimable, the state the person's Yes leaves. */
async function claimable(
  { database, agent }: Pick<Setup, "database" | "agent">,
  intentId: number,
  cart: Record<string, unknown>,
) {
  await agent("report_order_cart", { intent_id: intentId, ...cart });
  setState(database, intentId, "claimable");
}

/** A claimed lunch, still placing, at 10:30. */
async function claimedLunch(setup: Setup, cart = lunchCart()) {
  setup.setNow("2026-01-05T10:30:00.000Z");
  await claimable(setup, setup.lunchId, cart);
  const reply = await setup.agent("claim_order", {
    intent_id: setup.lunchId,
    mutation_id: firstClaim,
  });
  assert.equal(reply.state, "placing");
  return reply;
}

/** Puts the grocery intent on the lunch's day, holding `total` of the payer's budget. */
function holdBudget(
  { database, admin, groceryId }: Setup,
  total: number,
  state: string,
) {
  database
    .prepare("UPDATE plan_order_intents SET day = ?, state = ? WHERE id = ?")
    .run(day, state, groceryId);
  database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, ?, 0, ?, '2026-01-05T09:00:00.000Z')",
    )
    .run(admin.user.id, groceryId, total, total);
}

test("an approved lunch with no cart is listed as needs_cart; a second claim is refused and a retry replays the first", async (context) => {
  const { database, setNow, agent, lunchId } = await withIntents(context);
  setNow("2026-01-05T10:30:00.000Z");
  const before = await due(agent);
  assert.deepEqual(
    before.map((order) => [order.intent_id, order.status, order.cart]),
    [[lunchId, "needs_cart", null]],
  );

  const reported = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(),
  });
  assert.equal(reported.state, "awaiting_confirm");
  // The person's Yes is 5.3's; here it is the state the Yes leaves behind.
  setState(database, lunchId, "claimable");
  const after = await due(agent);
  assert.deepEqual(
    after.map((order) => [order.status, order.cart?.total_cents]),
    [["claimable", 2100]],
  );

  const claimed = await agent("claim_order", {
    intent_id: lunchId,
    mutation_id: firstClaim,
  });
  assert.equal(claimed.state, "placing");
  assert.deepEqual(
    await agent("claim_order", { intent_id: lunchId, mutation_id: otherClaim }),
    { error: "order_claimed" },
  );
  const retried = await agent("claim_order", {
    intent_id: lunchId,
    mutation_id: firstClaim,
  });
  assert.deepEqual(retried, claimed);
  assert.deepEqual(await due(agent), [], "a placing intent is not due");
});

test("the due list holds only today's approved or claimable intents inside their windows", async (context) => {
  const { database, setNow, agent, lunchId } = await withIntents(context);
  setNow("2026-01-05T09:59:00.000Z");
  assert.deepEqual(await due(agent), []);
  setNow("2026-01-05T10:00:00.000Z");
  assert.deepEqual(
    (await due(agent)).map((order) => order.intent_id),
    [lunchId],
  );
  for (const state of ["unapproved", "awaiting_confirm", "cancelled"]) {
    setState(database, lunchId, state);
    assert.deepEqual(await due(agent), [], state);
  }
  setState(database, lunchId, "approved");
  setNow("2026-01-05T11:30:00.000Z");
  assert.deepEqual(await due(agent), []);
});

test("a due row's window_end equals the window_end its claim returns", async (context) => {
  const setup = await withIntents(context);
  const { agent, lunchId } = setup;
  setup.setNow("2026-01-05T10:30:00.000Z");
  await claimable(setup, lunchId, lunchCart());
  const [order] = (await due(agent)) as (DueOrder & { window_end: string })[];
  const reply = await agent("claim_order", {
    intent_id: lunchId,
    mutation_id: firstClaim,
  });
  assert.equal(order?.window_end, "2026-01-05T11:30:00.000Z");
  assert.equal((reply.claim as ClaimReply).window_end, order?.window_end);
});

test("a window that starts before the day-start hour ends on the next calendar date", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, agent } = setup;
  database
    .prepare("UPDATE users SET day_start_hour = 12 WHERE id = ?")
    .run(admin.user.id);
  setup.setNow("2026-01-06T10:30:00.000Z");
  const [order] = (await due(agent)) as (DueOrder & { window_end: string })[];
  assert.deepEqual(
    [order?.day, order?.window_end],
    ["2026-01-05", "2026-01-06T11:30:00.000Z"],
  );
});

test("a claim is void once its window closes, and a retry then reports it expired", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId, groceryId } = setup;
  await claimedLunch(setup);
  const read = async (when: string) => {
    setNow(when);
    const reply = await agent("claim_order", {
      intent_id: lunchId,
      mutation_id: firstClaim,
    });
    return (reply.claim as ClaimReply).expired;
  };
  assert.equal(await read("2026-01-05T11:29:59.999Z"), false);
  assert.equal(await read("2026-01-05T11:30:00.000Z"), true);

  setNow("2026-01-06T10:30:00.000Z");
  await claimable(setup, groceryId, groceryCart());
  setNow("2026-01-06T11:30:00.000Z");
  assert.deepEqual(
    await agent("claim_order", {
      intent_id: groceryId,
      mutation_id: otherClaim,
    }),
    { error: "order_window_closed" },
  );
  assert.equal(claims(database).length, 1);
  assert.equal(stateOf(database, groceryId), "claimable");
});

test("a claim over the limit writes no claim row, whether the other intent is placing or uncertain, and an approved allowance lets it through", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, lunchId } = setup;
  setup.setNow("2026-01-05T10:30:00.000Z");
  await claimable(setup, lunchId, lunchCart());
  holdBudget(setup, 900, "placing");
  for (const holding of ["placing", "uncertain"]) {
    setState(database, setup.groceryId, holding);
    const reply = await agent("claim_order", {
      intent_id: lunchId,
      mutation_id: firstClaim,
    });
    assert.deepEqual(
      [reply.state, reply.over_limit, reply.out_of_pocket_cents, reply.claim],
      ["awaiting_confirm", true, 500, null],
      holding,
    );
    assert.equal(claims(database).length, 0);
    setState(database, lunchId, "claimable");
  }
  database.exec(
    "UPDATE plan_order_carts SET approved_out_of_pocket_cents = 500 WHERE intent_id = 1",
  );
  assert.equal(
    (
      await agent("claim_order", {
        intent_id: lunchId,
        mutation_id: firstClaim,
      })
    ).state,
    "placing",
  );
});

test("placed within the allowance ends placed; the first result wins and replays never read the budget", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, lunchId, groceryId } = setup;
  await claimedLunch(setup);
  const report = (result: Record<string, unknown>) =>
    agent("report_order_result", {
      intent_id: lunchId,
      mutation_id: firstClaim,
      result,
    });
  const first = await report(placed(2100));
  assert.deepEqual([first.applied, first.state], [true, "placed"]);
  assert.deepEqual(claims(database), [
    {
      result_kind: "placed",
      result_total_cents: 2100,
      result_out_of_pocket_cents: 0,
      overage_cents: 0,
      external_order_id: "example-order-1",
      failure_reason: null,
    },
  ]);
  assert.equal(
    database.prepare("SELECT cleared_at FROM plan_order_carts").pluck().get(),
    null,
    "the claimed cart stays current",
  );
  // A cartless placing intent on the lunch's own day would stop a fresh budget read, so a replay must not make one.
  database
    .prepare(
      "UPDATE plan_order_intents SET day = ?, state = 'placing' WHERE id = ?",
    )
    .run(day, groceryId);
  for (const result of [
    placed(2100),
    { kind: "failed", reason: "Item sold out" },
  ]) {
    const replay = await report(result);
    assert.deepEqual([replay.applied, replay.state], [false, "placed"]);
  }
  assert.equal(claims(database)[0]?.result_kind, "placed");
  const retried = await agent("claim_order", {
    intent_id: lunchId,
    mutation_id: firstClaim,
  });
  assert.equal(retried.state, "placed");
});

test("a placed total over the allowance leaves the intent uncertain with the overage stored", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, lunchId } = setup;
  await claimedLunch(setup, lunchCart({ total_cents: 1900 }));
  holdBudget(setup, 700, "uncertain");
  const reply = await agent("report_order_result", {
    intent_id: lunchId,
    mutation_id: firstClaim,
    result: placed(2300),
  });
  assert.deepEqual([reply.applied, reply.state], [true, "uncertain"]);
  assert.equal((reply.claim as ClaimReply).result?.overage_cents, 100);
  assert.equal(claims(database)[0]?.overage_cents, 100);
});

test("a late placed result on an uncertain intent is placed and counts against its day", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, agent, lunchId, groceryId } = setup;
  await claimedLunch(setup);
  setState(database, lunchId, "uncertain");
  setup.setNow("2026-01-05T12:00:00.000Z");
  const reply = await agent("report_order_result", {
    intent_id: lunchId,
    mutation_id: firstClaim,
    result: placed(1900),
  });
  assert.deepEqual([reply.applied, reply.state], [true, "placed"]);
  assert.equal(
    remainingOnDay(
      database,
      admin.user.id,
      { id: 1, daily_cents: 2500 },
      day,
      groceryId,
    ),
    600,
  );
});

test("failed inside the window returns the intent to approved with the reason; after the window or on an uncertain intent it is failed", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId, groceryId } = setup;
  await claimedLunch(setup);
  database.exec("UPDATE plan_order_intents SET changed_after_approval = 1");
  setNow("2026-01-05T10:40:00.000Z");
  const failed = (intentId: number, id: string) =>
    agent("report_order_result", {
      intent_id: intentId,
      mutation_id: id,
      result: { kind: "failed", reason: "Store closed" },
    });
  assert.equal((await failed(lunchId, firstClaim)).state, "approved");
  assert.deepEqual(claims(database), [
    {
      result_kind: "failed",
      result_total_cents: null,
      result_out_of_pocket_cents: null,
      overage_cents: null,
      external_order_id: null,
      failure_reason: "Store closed",
    },
  ]);
  assert.equal(
    database
      .prepare(
        "SELECT cleared_at IS NOT NULL AS cleared FROM plan_order_carts WHERE intent_id = ?",
      )
      .pluck()
      .get(lunchId),
    1,
  );
  assert.equal(
    database
      .prepare(
        "SELECT changed_after_approval FROM plan_order_intents WHERE id = ?",
      )
      .pluck()
      .get(lunchId),
    1,
  );
  const listed = await due(agent);
  assert.deepEqual(
    listed.map((order) => [order.status, order.last_failure]),
    [["needs_cart", "Store closed"]],
  );

  setNow("2026-01-06T10:30:00.000Z");
  await claimable(setup, groceryId, groceryCart());
  await agent("claim_order", { intent_id: groceryId, mutation_id: otherClaim });
  setNow("2026-01-06T11:31:00.000Z");
  assert.equal((await failed(groceryId, otherClaim)).state, "failed");

  setNow("2026-01-05T10:45:00.000Z");
  await claimable(setup, lunchId, lunchCart({ total_cents: 1900 }));
  await agent("claim_order", { intent_id: lunchId, mutation_id: laterClaim });
  setState(database, lunchId, "uncertain");
  assert.equal((await failed(lunchId, laterClaim)).state, "failed");
});

test("cart_changed follows the report cart rules inside the window and fails after it or on an uncertain intent", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId, groceryId } = setup;
  await claimedLunch(setup);
  const changed = (intentId: number, id: string, cart: object) =>
    agent("report_order_result", {
      intent_id: intentId,
      mutation_id: id,
      result: { kind: "cart_changed", cart },
    });
  const same = await changed(lunchId, firstClaim, lunchCart());
  assert.deepEqual(
    [same.applied, same.state, same.reason],
    [true, "claimable", null],
  );
  assert.equal(
    database.prepare("SELECT count(*) FROM plan_order_carts").pluck().get(),
    1,
  );
  assert.deepEqual(claims(database)[0], {
    result_kind: "cart_changed",
    result_total_cents: null,
    result_out_of_pocket_cents: null,
    overage_cents: null,
    external_order_id: null,
    failure_reason: null,
  });

  await agent("claim_order", { intent_id: lunchId, mutation_id: otherClaim });
  const different = await changed(
    lunchId,
    otherClaim,
    lunchCart({ total_cents: 1900 }),
  );
  assert.deepEqual(
    [different.state, different.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT total_cents, cleared_at IS NULL AS current FROM plan_order_carts ORDER BY id",
      )
      .all(),
    [
      { total_cents: 2100, current: 0 },
      { total_cents: 1900, current: 1 },
    ],
  );

  // An uncertain intent takes the table's row whatever the window: failed, with no new cart.
  await claimable(setup, lunchId, lunchCart({ total_cents: 1900 }));
  await agent("claim_order", { intent_id: lunchId, mutation_id: lastClaim });
  setState(database, lunchId, "uncertain");
  const uncertain = await changed(
    lunchId,
    lastClaim,
    lunchCart({ total_cents: 1500 }),
  );
  assert.deepEqual(
    [uncertain.applied, uncertain.state, uncertain.reason],
    [true, "failed", null],
  );
  assert.equal(
    database.prepare("SELECT count(*) FROM plan_order_carts").pluck().get(),
    2,
  );
  assert.equal(claims(database)[2]?.result_kind, "cart_changed");

  setNow("2026-01-06T10:30:00.000Z");
  await claimable(setup, groceryId, groceryCart());
  await agent("claim_order", { intent_id: groceryId, mutation_id: laterClaim });
  setNow("2026-01-06T11:30:00.000Z");
  assert.equal(
    (await changed(groceryId, laterClaim, groceryCart())).state,
    "failed",
  );
});

test("a result needs the claim's own intent, and a report after a resolve is not applied", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, lunchId, groceryId } = setup;
  await claimedLunch(setup);
  const result = { kind: "failed", reason: "Store closed" };
  assert.deepEqual(
    await agent("report_order_result", {
      intent_id: lunchId,
      mutation_id: otherClaim,
      result,
    }),
    { error: "not_found" },
  );
  assert.deepEqual(
    await agent("report_order_result", {
      intent_id: groceryId,
      mutation_id: firstClaim,
      result,
    }),
    { error: "mutation_conflict" },
  );
  assert.deepEqual(
    await agent("claim_order", {
      intent_id: groceryId,
      mutation_id: firstClaim,
    }),
    { error: "mutation_conflict" },
  );
  database.exec(
    "UPDATE plan_order_claims SET resolution = 'abandoned', resolved_at = '2026-01-05T11:00:00.000Z'",
  );
  setState(database, lunchId, "cancelled");
  const reply = await agent("report_order_result", {
    intent_id: lunchId,
    mutation_id: firstClaim,
    result: placed(2100),
  });
  assert.deepEqual([reply.applied, reply.state], [false, "cancelled"]);
  assert.equal(claims(database)[0]?.result_kind, null);
});

test("another owner can neither see, claim nor report on an intent", async (context) => {
  const setup = await withIntents(context);
  const { memberAgent, agent, lunchId } = setup;
  setup.setNow("2026-01-05T10:30:00.000Z");
  await claimable(setup, lunchId, lunchCart());
  assert.deepEqual(
    (await due(agent)).map((order) => order.intent_id),
    [lunchId],
  );
  assert.deepEqual(await due(memberAgent), []);
  await agent("claim_order", { intent_id: lunchId, mutation_id: firstClaim });
  assert.deepEqual(
    await memberAgent("claim_order", {
      intent_id: lunchId,
      mutation_id: otherClaim,
    }),
    { error: "not_found" },
  );
  assert.deepEqual(
    await memberAgent("report_order_result", {
      intent_id: lunchId,
      mutation_id: firstClaim,
      result: placed(2100),
    }),
    { error: "not_found" },
  );
});
