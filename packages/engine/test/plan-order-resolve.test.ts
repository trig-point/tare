import assert from "node:assert/strict";
import { remainingOnDay } from "../src/plan/order-budget.ts";
import { test } from "./support/hang-ceiling.ts";
import { call, day, lunchCart, withIntents } from "./support/plan-orders.ts";

const firstClaim = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const resolveId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const otherResolve = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const setState = (database: Setup["database"], id: number, state: string) =>
  database
    .prepare("UPDATE plan_order_intents SET state = ? WHERE id = ?")
    .run(state, id);

type Setup = Awaited<ReturnType<typeof withIntents>>;

/** A claimed lunch the driver left uncertain; the browser clock is set back because its token expires. */
async function uncertainLunch(setup: Setup, cart = lunchCart()) {
  const { database, agent, lunchId } = setup;
  setup.setNow("2026-01-05T10:30:00.000Z");
  await agent("report_order_cart", { intent_id: lunchId, ...cart });
  setState(database, lunchId, "claimable");
  await agent("claim_order", { intent_id: lunchId, mutation_id: firstClaim });
  setState(database, lunchId, "uncertain");
  setup.setNow("2026-01-01T00:00:20.000Z");
}
const resolve = (setup: Setup, body: Record<string, unknown>) =>
  call(setup.admin, "POST", "/api/plan/orders/resolve", {
    intent_id: setup.lunchId,
    ...body,
  });
const stateOf = (setup: Setup) =>
  setup.database
    .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
    .pluck()
    .get(setup.lunchId);

test("a resolved placed total counts against the day, a replay returns the stored resolution, and a reused mutation id with another outcome, total or intent is a mutation_conflict", async (context) => {
  const setup = await withIntents(context);
  await uncertainLunch(setup);
  const body = { mutation_id: resolveId, outcome: "placed", total_cents: 1900 };
  const first = await resolve(setup, body);
  assert.deepEqual([first.status, first.body.state], [200, "placed"]);
  assert.deepEqual(first.body.claim.resolution.total_cents, 1900);
  assert.deepEqual(
    remainingOnDay(
      setup.database,
      setup.admin.user.id,
      { id: 1, daily_cents: 2500 },
      day,
      setup.groceryId,
    ),
    600,
  );
  const replay = await resolve(setup, body);
  assert.deepEqual([replay.status, replay.body], [200, first.body]);
  for (const changed of [
    { ...body, total_cents: 2000 },
    { ...body, outcome: "abandoned", total_cents: undefined },
    { ...body, intent_id: setup.groceryId },
  ]) {
    const reply = await resolve(setup, changed);
    assert.deepEqual(
      [reply.status, reply.body.error.code],
      [409, "mutation_conflict"],
    );
  }
  assert.equal(stateOf(setup), "placed");
});

test("not placed fails the intent and abandoned cancels it, each closing its open question", async (context) => {
  const setup = await withIntents(context);
  await uncertainLunch(setup);
  for (const [outcome, mutation_id, state] of [
    ["not_placed", resolveId, "failed"],
    ["abandoned", otherResolve, "cancelled"],
  ]) {
    setup.database.exec(
      "UPDATE plan_order_claims SET resolution = NULL, resolved_at = NULL, resolve_mutation_id = NULL; UPDATE plan_order_intents SET state = 'uncertain', cancelled_at = NULL WHERE purpose = 'lunch'",
    );
    const question = setup.database
      .prepare(
        "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'order_uncertain', ?, 'Example', '{}', 'open', '2026-01-01T00:00:10.000Z') RETURNING id",
      )
      .pluck()
      .get(setup.admin.user.id, String(setup.lunchId));
    const reply = await resolve(setup, { mutation_id, outcome });
    assert.equal(reply.body.state, state);
    assert.equal(
      setup.database
        .prepare("SELECT status FROM questions WHERE id = ?")
        .pluck()
        .get(question),
      "answered",
    );
  }
});

test("resolve is browser-only, needs an uncertain intent, a total exactly when placed, and never reaches another owner's", async (context) => {
  const setup = await withIntents(context);
  await uncertainLunch(setup);
  const body = { mutation_id: resolveId, outcome: "abandoned" };
  const refused = await setup.agent("resolve_order", {
    intent_id: setup.lunchId,
    ...body,
  });
  assert.ok(refused.error);
  for (const badTotal of [
    { outcome: "placed" },
    { outcome: "not_placed", total_cents: 1900 },
  ]) {
    const reply = await resolve(setup, { ...body, ...badTotal });
    assert.equal(reply.status, 400);
  }
  const notUncertain = await call(
    setup.admin,
    "POST",
    "/api/plan/orders/resolve",
    { intent_id: setup.groceryId, ...body },
  );
  assert.deepEqual(
    [notUncertain.status, notUncertain.body.error.code],
    [409, "order_transition_not_allowed"],
  );
  const foreign = await call(setup.member, "POST", "/api/plan/orders/resolve", {
    intent_id: setup.lunchId,
    ...body,
  });
  assert.deepEqual(
    [foreign.status, foreign.body.error.code],
    [404, "not_found"],
  );
  assert.equal(stateOf(setup), "uncertain");
});

test("an uncertain intent holds its placed result's total, not its cart's, and a resolve leaves that result as reported", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, agent, lunchId, groceryId } = setup;
  setup.setNow("2026-01-05T10:30:00.000Z");
  await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 1900 }),
  });
  setState(database, lunchId, "claimable");
  await agent("claim_order", { intent_id: lunchId, mutation_id: firstClaim });
  // Another uncertain order holding 700 makes the 2300 checkout exceed the allowance.
  database
    .prepare(
      "UPDATE plan_order_intents SET day = ?, state = 'uncertain' WHERE id = ?",
    )
    .run(day, groceryId);
  database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 700, 0, 700, '2026-01-05T09:00:00.000Z')",
    )
    .run(admin.user.id, groceryId);
  const reply = await agent("report_order_result", {
    intent_id: lunchId,
    mutation_id: firstClaim,
    result: {
      kind: "placed",
      total_cents: 2300,
      out_of_pocket_cents: 0,
      external_order_id: "example-order-1",
    },
  });
  assert.equal(reply.state, "uncertain");
  const remaining = () =>
    remainingOnDay(
      database,
      admin.user.id,
      { id: 1, daily_cents: 2500 },
      day,
      groceryId,
    );
  assert.equal(remaining(), 200);
  setup.setNow("2026-01-01T00:00:20.000Z");
  const resolved = await resolve(setup, {
    mutation_id: resolveId,
    outcome: "placed",
    total_cents: 2100,
  });
  assert.deepEqual(
    [
      resolved.body.claim.result.total_cents,
      resolved.body.claim.resolution.total_cents,
    ],
    [2300, 2100],
  );
  assert.equal(remaining(), 400);
});
