import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { call, rowCount, withIntents } from "./support/plan-orders.ts";

const card = { card_id: "card-a", brand: "Visa", last_four: "0001" };
const other = { ...card, card_id: "card-b" };

test("a card report replaces only its own person's list and a bad one changes nothing", async (context) => {
  const { database, admin, agent, memberAgent } = await withIntents(context);
  const stored = () =>
    database
      .prepare("SELECT user_id, card_id FROM plan_cards ORDER BY 1, 2")
      .all();
  const report = (cards: unknown[], as = agent) =>
    as("report_payment_cards", { cards });

  const first = await report([], memberAgent);
  assert.deepEqual(
    database.prepare("SELECT reported_at FROM plan_card_reports").all(),
    [{ reported_at: first.reported_at }],
  );
  assert.deepEqual(Object.keys(await report([card, other])), ["reported_at"]);
  // Sixteen digits that fail the Luhn check: a vendor's own numeric id.
  await report([{ ...card, card_id: "4111111111111112" }], memberAgent);
  await report([other]);
  const after = stored();
  assert.equal(after.length, 2);

  for (const cards of [
    [card, card],
    [{ ...card, brand: "Visa \u0664" }],
    [{ ...card, brand: "x".repeat(21) }],
    [{ ...card, last_four: "123" }],
    [{ ...card, card_id: "4111111111111111" }],
    [{ ...card, card_id: "4111 1111-1111 1111" }],
    Array.from({ length: 31 }, (_, index) => ({
      ...card,
      card_id: `card-${index}`,
    })),
  ]) {
    assert.deepEqual(
      await call(admin, "POST", "/api/plan/payment-cards", { cards }),
      { status: 400, body: { error: { code: "invalid_request" } } },
    );
    assert.doesNotMatch(String((await report(cards)).error), /card-|4111/);
  }
  assert.deepEqual(stored(), after);
  for (const name of ["read_plan_settings", "read_week_context"])
    assert.doesNotMatch(JSON.stringify(await agent(name, {})), /card-/);

  await report([]);
  assert.equal(rowCount(database, "plan_card_reports"), 2);
  assert.equal(stored().length, 1);
});
