import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { lunchCart, withIntents } from "./support/plan-orders.ts";

const firstClaim = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherClaim = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface DueOrder {
  intent_id: number;
  status: string;
  cart: { total_cents: number } | null;
}

test("an approved lunch with no cart is listed as needs_cart; a second claim is refused and a retry replays the first", async (context) => {
  const { database, setNow, agent, lunchId } = await withIntents(context);
  setNow("2026-01-05T10:30:00.000Z");
  const before = (await agent("list_due_orders", {})).orders as DueOrder[];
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
  database
    .prepare("UPDATE plan_order_intents SET state = 'claimable' WHERE id = ?")
    .run(lunchId);
  const after = (await agent("list_due_orders", {})).orders as DueOrder[];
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
  assert.deepEqual(
    (await agent("list_due_orders", {})).orders,
    [],
    "a placing intent is no longer due",
  );
});
