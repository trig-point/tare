import assert from "node:assert/strict";
import { assertionHeader, signAccessToken } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  groceryCart,
  lunchCart,
  rowCount,
  withIntents,
  workPayer,
} from "./support/plan-orders.ts";

const card = { card_id: "card-a", brand: "Visa", last_four: "0001" };
const other = { ...card, card_id: "card-b" };
const spare = { ...workPayer, name: "Épicerie" };
const claimId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

test("a chosen card follows the payer onto the claim, and a gone one asks once and stops it", async (context) => {
  const users = await withIntents(context);
  const { database, admin, member, agent, app, setNow, lunchId, groceryId } =
    users;
  const read = async (person = admin) =>
    (await call(person, "GET", "/api/plan/payer-cards")).body;
  const pick = (payer: string, card_id: string | null, person = admin) =>
    call(person, "POST", "/api/plan/payer-cards", { payer, card_id });
  const questions = () =>
    database
      .prepare(
        "SELECT subject_ref, status FROM questions WHERE kind = 'payer_card_missing' ORDER BY id",
      )
      .all();
  const unavailable = {
    status: 409,
    body: { error: { code: "payer_card_unavailable" } },
  };

  await agent("save_plan_settings", { payers: [workPayer, spare] });
  await agent("report_payment_cards", { cards: [card, other] });
  assert.equal((await pick("Work", "card-a")).status, 200);
  assert.equal((await pick("Épicerie", "card-b")).status, 200);
  assert.deepEqual(await pick("Work", "card-z"), unavailable);
  assert.deepEqual(await pick("Nobody", "card-a"), unavailable);
  assert.deepEqual(await pick("Work", "card-a", member), unavailable);

  const service = assertionHeader(
    await signAccessToken({
      sub: "",
      common_name: "example-driver",
      exp: 4_000_000_000,
    }),
  );
  for (const method of ["GET", "POST"])
    assert.equal(
      (
        await app.request("/api/plan/payer-cards", {
          method,
          headers: { ...service, "X-Requested-With": "XMLHttpRequest" },
        })
      ).status,
      403,
    );

  // An edit keeps the choice; a removal closes nothing that was never asked, and a re-add restores it.
  await agent("save_plan_settings", {
    payers: [{ ...workPayer, daily_cents: 3000 }],
  });
  await agent("report_payment_cards", { cards: [card] });
  assert.deepEqual(questions(), []);
  await agent("save_plan_settings", {
    payers: [workPayer, { ...spare, name: "épicerie" }],
  });
  assert.deepEqual(questions(), [{ subject_ref: "épicerie", status: "open" }]);
  assert.deepEqual((await read()).choices, [
    { payer: "Work", card_id: "card-a", missing: false },
    { payer: "épicerie", card_id: "card-b", missing: true },
  ]);
  assert.deepEqual(await read(member), { cards: [], choices: [] });
  assert.deepEqual(
    (await call(member, "GET", "/api/questions")).body.questions,
    [],
  );
  await agent("save_plan_settings", { payers: [workPayer] });
  assert.equal((await pick("Work", "card-a")).status, 200);
  await agent("report_payment_cards", { cards: [card, other] });

  setNow("2026-01-05T10:30:00.000Z");
  const claimable = async (id: number, cart: object) => {
    await agent("report_order_cart", { intent_id: id, ...cart });
    database
      .prepare("UPDATE plan_order_intents SET state = 'claimable' WHERE id = ?")
      .run(id);
  };
  const claim = (intent_id: number, mutation_id: string) =>
    agent("claim_order", { intent_id, mutation_id });
  const claimedCard = (reply: Awaited<ReturnType<typeof claim>>) =>
    (reply.claim as { card_id: string | null }).card_id;
  const dueCard = async () =>
    ((await agent("list_due_orders", {})).orders as { card_id: string }[]).map(
      (order) => order.card_id,
    );
  await claimable(lunchId, lunchCart());
  assert.deepEqual(await dueCard(), ["card-a"]);
  assert.equal(claimedCard(await claim(lunchId, claimId)), "card-a");
  database.prepare("UPDATE plan_payer_cards SET card_id = 'card-b'").run();
  assert.equal(claimedCard(await claim(lunchId, claimId)), "card-a");

  setNow("2026-01-06T10:30:00.000Z");
  const grocery = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  // Over the limit too: the card check comes first, so nothing moves and nothing is asked twice.
  await claimable(
    groceryId,
    groceryCart({ subtotal_cents: 9000, total_cents: 9000 }),
  );
  await agent("report_payment_cards", { cards: [card] });
  const asked = rowCount(database, "questions");
  assert.equal((await claim(groceryId, grocery)).error, "payer_card_missing");
  assert.equal(rowCount(database, "questions"), asked);
  assert.equal(rowCount(database, "plan_order_claims"), 1);
  assert.deepEqual(await dueCard(), ["card-b"]);

  const open = database
    .prepare(
      "SELECT id FROM questions WHERE kind = 'payer_card_missing' AND status = 'open'",
    )
    .pluck()
    .get() as number;
  setNow("2026-01-01T00:00:20.000Z");
  const dismissed = await call(admin, "POST", "/api/questions/answer", {
    id: open,
    answer: { action: "dismiss" },
  });
  assert.equal(dismissed.status, 200);
  await agent("report_payment_cards", { cards: [card] });
  const statuses = () =>
    questions().map((row) => (row as { status: string }).status);
  assert.deepEqual(statuses(), ["answered", "answered"]);
  assert.equal((await read()).choices[0].card_id, "card-b");
  // Back and gone again is a new absence; the card's return closes its question.
  await agent("report_payment_cards", { cards: [card, other] });
  await agent("report_payment_cards", { cards: [card] });
  assert.deepEqual(statuses(), ["answered", "answered", "open"]);
  await agent("report_payment_cards", { cards: [card, other] });
  await agent("report_payment_cards", { cards: [card] });
  assert.deepEqual(statuses(), ["answered", "answered", "answered", "open"]);
  assert.equal((await pick("Work", null)).status, 200);
  assert.deepEqual(statuses(), [
    "answered",
    "answered",
    "answered",
    "answered",
  ]);

  setNow("2026-01-06T10:30:00.000Z");
  await claimable(groceryId, groceryCart());
  assert.equal(claimedCard(await claim(groceryId, grocery)), null);
});
