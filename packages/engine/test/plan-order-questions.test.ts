import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Database } from "better-sqlite3";
import { createOrderQuestionKinds } from "../src/inbound/questions.ts";
import { createOrderWindowCloseJob } from "../src/plan/order-window-close.ts";
import { selectCartRestaurant } from "../src/queries/plan-orders/select-cart-restaurant.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  day,
  groceryCart,
  groceryDay,
  lunchCart,
  withIntents,
} from "./support/plan-orders.ts";

type Setup = Awaited<ReturnType<typeof withIntents>>;
type Kind = "confirm_order" | "order_over_limit";

const lunchTime = "2026-01-05T10:30:00.000Z";
const groceryTime = "2026-01-06T10:30:00.000Z";
// A browser's Access token expires, so a person answers with the clock set back.
const browserTime = "2026-01-01T00:00:20.000Z";
const firstClaim = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const bigCart = groceryCart({
  items: [{ name: "Rice", quantity: "1", price_cents: 3200 }],
  subtotal_cents: 3200,
  tip_cents: 400,
  total_cents: 3600,
});

interface QuestionRow {
  id: number;
  kind: string;
  prompt: string;
  status: string;
  schema: Record<string, unknown>;
}

function questionsFor(
  database: Database,
  intentId: number,
  status = "open",
): QuestionRow[] {
  return (
    database
      .prepare(
        "SELECT id, kind, prompt, status, answer_schema FROM questions WHERE subject_ref = ? AND status = ? ORDER BY id",
      )
      .all(String(intentId), status) as (QuestionRow & {
      answer_schema: string;
    })[]
  ).map(({ answer_schema, ...row }) => ({
    ...row,
    schema: JSON.parse(answer_schema),
  }));
}

function firstQuestion(database: Database, intentId: number, status = "open") {
  const [row] = questionsFor(database, intentId, status);
  assert.ok(row, `no ${status} question for intent ${intentId}`);
  return row;
}

const stateOf = (database: Database, intentId: number) =>
  database
    .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
    .pluck()
    .get(intentId);

const allowanceOf = (database: Database, intentId: number) =>
  database
    .prepare(
      "SELECT approved_out_of_pocket_cents FROM plan_order_carts WHERE intent_id = ? AND cleared_at IS NULL",
    )
    .pluck()
    .get(intentId);

async function answer(
  setup: Setup,
  driverTime: string,
  id: number,
  action: string | Record<string, unknown>,
  person = setup.admin,
) {
  setup.setNow(browserTime);
  const reply = await call(person, "POST", "/api/questions/answer", {
    id,
    answer: typeof action === "string" ? { action } : action,
  });
  setup.setNow(driverTime);
  return reply;
}

/** Another intent holds `total` of the payer's budget on `onDay`. */
function spendElsewhere(
  setup: Setup,
  otherId: number,
  onDay: string,
  total: number,
) {
  const { database } = setup;
  database
    .prepare(
      "UPDATE plan_order_intents SET day = ?, state = 'placing' WHERE id = ?",
    )
    .run(onDay, otherId);
  database
    .prepare("DELETE FROM plan_order_carts WHERE intent_id = ?")
    .run(otherId);
  database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, ?, 0, ?, '2026-01-01T00:00:05.000Z')",
    )
    .run(setup.admin.user.id, otherId, total, total);
}

const reportGrocery = (setup: Setup, cart = groceryCart()) =>
  setup.agent("report_order_cart", { intent_id: setup.groceryId, ...cart });
const claim = (setup: Setup, intentId: number) =>
  setup.agent("claim_order", { intent_id: intentId, mutation_id: firstClaim });

/** Reports the grocery cart and taps Yes, which leaves it claimable. */
async function confirmedGrocery(setup: Setup) {
  await reportGrocery(setup);
  const asked = firstQuestion(setup.database, setup.groceryId);
  await answer(setup, groceryTime, asked.id, "yes");
}

test("a lunch is confirmed with a real Yes, claimed and placed", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId } = setup;
  setNow(lunchTime);
  const reported = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(),
  });
  assert.equal(reported.reason, "needs_confirmation");
  const question = firstQuestion(database, lunchId);
  assert.equal(question.kind, "confirm_order");
  assert.equal(questionsFor(database, lunchId).length, 1);
  assert.match(question.prompt, /\$21\.00/);

  assert.equal(
    (await answer(setup, lunchTime, question.id, "yes")).status,
    200,
  );
  assert.equal(stateOf(database, lunchId), "claimable");
  assert.equal((await claim(setup, lunchId)).state, "placing");
  const placed = await agent("report_order_result", {
    intent_id: lunchId,
    mutation_id: firstClaim,
    result: {
      kind: "placed",
      total_cents: 2100,
      out_of_pocket_cents: 0,
      external_order_id: "example-1001",
    },
  });
  assert.deepEqual([placed.applied, placed.state], [true, "placed"]);
});

const raiseRows: [string, Kind, (setup: Setup) => Promise<unknown>][] = [
  [
    "a lunch cart that needs confirmation",
    "confirm_order",
    async (setup) => {
      setup.setNow(lunchTime);
      await setup.agent("report_order_cart", {
        intent_id: setup.lunchId,
        ...lunchCart(),
      });
    },
  ],
  [
    "a grocery cart over the limit",
    "order_over_limit",
    async (setup) => {
      setup.setNow(groceryTime);
      await reportGrocery(setup, bigCart);
    },
  ],
  [
    "a grocery cart that differs from the stored one",
    "confirm_order",
    async (setup) => {
      setup.setNow(groceryTime);
      await reportGrocery(setup);
      await reportGrocery(
        setup,
        groceryCart({ total_cents: 950, subtotal_cents: 950 }),
      );
    },
  ],
  [
    "a claim over the limit",
    "order_over_limit",
    async (setup) => {
      setup.setNow(groceryTime);
      await confirmedGrocery(setup);
      spendElsewhere(setup, setup.lunchId, groceryDay, 2100);
      await claim(setup, setup.groceryId);
    },
  ],
  [
    "a checkout cart that changed",
    "confirm_order",
    async (setup) => {
      setup.setNow(groceryTime);
      await confirmedGrocery(setup);
      await claim(setup, setup.groceryId);
      await setup.agent("report_order_result", {
        intent_id: setup.groceryId,
        mutation_id: firstClaim,
        result: {
          kind: "cart_changed",
          cart: groceryCart({ total_cents: 950, subtotal_cents: 950 }),
        },
      });
    },
  ],
];
for (const [name, kind, act] of raiseRows)
  test(`${name} raises one ${kind} question`, async (context) => {
    const setup = await withIntents(context);
    await act(setup);
    const raised = [setup.lunchId, setup.groceryId].flatMap((id) =>
      questionsFor(setup.database, id),
    );
    assert.deepEqual(
      raised.map((question) => question.kind),
      [kind],
    );
  });

test("an identical report or a repeated result keeps the same question and raises nothing", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId } = setup;
  setNow(lunchTime);
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  const first = firstQuestion(database, lunchId);
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  assert.deepEqual(
    questionsFor(database, lunchId).map((question) => question.id),
    [first.id],
  );

  await answer(setup, lunchTime, first.id, "yes");
  await claim(setup, lunchId);
  const changed = {
    intent_id: lunchId,
    mutation_id: firstClaim,
    result: { kind: "cart_changed", cart: lunchCart({ total_cents: 1900 }) },
  };
  assert.equal((await agent("report_order_result", changed)).applied, true);
  const second = firstQuestion(database, lunchId);
  assert.equal((await agent("report_order_result", changed)).applied, false);
  assert.deepEqual(
    questionsFor(database, lunchId).map((question) => question.id),
    [second.id],
  );
});

test("an identical checkout cart that is now over the limit asks again", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId, groceryId } = setup;
  setNow(groceryTime);
  await confirmedGrocery(setup);
  await claim(setup, groceryId);
  spendElsewhere(setup, lunchId, groceryDay, 2100);
  const reply = await agent("report_order_result", {
    intent_id: groceryId,
    mutation_id: firstClaim,
    result: { kind: "cart_changed", cart: groceryCart() },
  });
  assert.deepEqual(
    [reply.state, reply.reason],
    ["awaiting_confirm", "over_limit"],
  );
  assert.deepEqual(
    questionsFor(database, groceryId).map((question) => question.kind),
    ["order_over_limit"],
  );
});

test("Yes on a cart that is now over the limit asks the over-limit question instead", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, lunchId, groceryId } = setup;
  setNow(lunchTime);
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  const asked = firstQuestion(database, lunchId);
  spendElsewhere(setup, groceryId, day, 900);
  const yes = await answer(setup, lunchTime, asked.id, "yes");
  assert.deepEqual(
    [yes.status, yes.body.error.code],
    [409, "order_superseded"],
  );
  assert.equal(stateOf(database, lunchId), "awaiting_confirm");
  assert.equal(firstQuestion(database, lunchId, "answered").id, asked.id);
  const next = firstQuestion(database, lunchId);
  assert.equal(next.kind, "order_over_limit");
  assert.equal(questionsFor(database, lunchId).length, 1);
  assert.equal(next.schema.out_of_pocket_cents, 500);
});

test("Approve once on a higher current amount asks again with the new amount", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, lunchId, groceryId } = setup;
  setNow(groceryTime);
  await reportGrocery(setup, bigCart);
  const shown = firstQuestion(database, groceryId);
  assert.equal(shown.schema.out_of_pocket_cents, 1100);
  assert.match(shown.prompt, /\$11\.00/);
  spendElsewhere(setup, lunchId, groceryDay, 1000);
  const stale = await answer(setup, groceryTime, shown.id, "approve_once");
  assert.deepEqual(
    [stale.status, stale.body.error.code],
    [409, "order_superseded"],
  );
  assert.equal(stateOf(database, groceryId), "awaiting_confirm");
  assert.equal(allowanceOf(database, groceryId), null);
  const again = firstQuestion(database, groceryId);
  assert.equal(again.schema.out_of_pocket_cents, 2100);
  assert.match(again.prompt, /\$21\.00/);
  assert.equal(questionsFor(database, groceryId).length, 1);
});

test("Approve once at the shown amount makes the order claimable until more is spent, and a changed cart is judged against the cap again", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, lunchId, groceryId } = setup;
  setNow(groceryTime);
  await reportGrocery(setup, bigCart);
  const shown = firstQuestion(database, groceryId);
  assert.equal(
    (await answer(setup, groceryTime, shown.id, "approve_once")).status,
    200,
  );
  assert.deepEqual(
    [stateOf(database, groceryId), allowanceOf(database, groceryId)],
    ["claimable", 1100],
  );

  spendElsewhere(setup, lunchId, groceryDay, 1000);
  const bounced = await claim(setup, groceryId);
  assert.deepEqual(
    [bounced.over_limit, bounced.out_of_pocket_cents],
    [true, 2100],
  );
  assert.equal(
    firstQuestion(database, groceryId).schema.out_of_pocket_cents,
    2100,
  );

  const changed = await reportGrocery(setup, { ...bigCart, total_cents: 3650 });
  assert.equal(changed.reason, "over_limit");
  assert.equal(allowanceOf(database, groceryId), null);
  assert.equal(questionsFor(database, groceryId).length, 1);
});

test("No and Skip cancel the order", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, lunchId, groceryId } = setup;
  setNow(lunchTime);
  await setup.agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(),
  });
  setNow(groceryTime);
  await reportGrocery(setup, bigCart);
  for (const [intentId, action, time] of [
    [lunchId, "no", lunchTime],
    [groceryId, "skip", groceryTime],
  ] as const) {
    const asked = firstQuestion(database, intentId);
    assert.equal((await answer(setup, time, asked.id, action)).status, 200);
    assert.equal(stateOf(database, intentId), "cancelled");
    assert.deepEqual(questionsFor(database, intentId), []);
  }
});

test("an agent cannot answer, another person cannot see or answer, and a closed question stays closed", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, agent, memberAgent, member, lunchId, groceryId } =
    setup;
  setNow(lunchTime);
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  setNow(groceryTime);
  await reportGrocery(setup, bigCart);
  const asked = [lunchId, groceryId].map((id) => firstQuestion(database, id));
  const [lunchAsk] = asked;
  assert.ok(lunchAsk);
  for (const question of asked) {
    const action = question.kind === "confirm_order" ? "yes" : "approve_once";
    assert.deepEqual(
      await agent("answer_question", { id: question.id, answer: { action } }),
      { error: "person_only" },
    );
    assert.equal(
      (await answer(setup, groceryTime, question.id, action, member)).status,
      404,
    );
  }
  assert.deepEqual((await memberAgent("list_questions", {})).questions, []);

  assert.equal(
    (await answer(setup, groceryTime, lunchAsk.id, "yes")).status,
    200,
  );
  const again = await answer(setup, groceryTime, lunchAsk.id, "yes");
  assert.deepEqual(
    [again.status, again.body.error.code],
    [409, "already_answered"],
  );
});

const fixture = (kind: string) =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/order-questions/${kind}.json`, import.meta.url),
      "utf8",
    ),
  );

function assertMatchesFixture(raised: QuestionRow) {
  const expected = fixture(raised.kind);
  assert.equal(raised.kind, expected.kind);
  const keys = (value: object) => Object.keys(value).sort();
  assert.deepEqual(keys(raised.schema), keys(expected.answer_schema));
  assert.deepEqual(raised.schema.oneOf, expected.answer_schema.oneOf);
  assert.deepEqual(
    keys(raised.schema.cart as object),
    keys(expected.answer_schema.cart),
  );
  assert.deepEqual(
    keys((raised.schema.cart as { items: object[] }).items[0] ?? {}),
    keys(expected.answer_schema.cart.items[0]),
  );
}

test("the questions the engine raises match the shared contract fixtures", async (context) => {
  const setup = await withIntents(context);
  const { database, setNow, lunchId, groceryId } = setup;
  setNow(lunchTime);
  await setup.agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(),
  });
  setNow(groceryTime);
  await reportGrocery(setup, bigCart);
  for (const intentId of [lunchId, groceryId])
    assertMatchesFixture(firstQuestion(database, intentId));
});

/** A grocery claim whose placed total is over the allowance, which leaves the intent uncertain. */
async function placedOverAllowance(setup: Setup) {
  setup.setNow(groceryTime);
  await confirmedGrocery(setup);
  await claim(setup, setup.groceryId);
  return setup.agent("report_order_result", {
    intent_id: setup.groceryId,
    mutation_id: firstClaim,
    result: {
      kind: "placed",
      total_cents: 3650,
      out_of_pocket_cents: 1150,
      external_order_id: "example-1002",
    },
  });
}

test("a placed result over the allowance raises one order_uncertain question, and Placed with a zero total resolves it", async (context) => {
  const setup = await withIntents(context);
  const { database, groceryId } = setup;
  const reported = await placedOverAllowance(setup);
  assert.deepEqual([reported.applied, reported.state], [true, "uncertain"]);
  const asked = firstQuestion(database, groceryId);
  assert.equal(asked.kind, "order_uncertain");
  assert.equal(questionsFor(database, groceryId).length, 1);
  assertMatchesFixture(asked);
  assert.deepEqual(
    [asked.schema.placed_total_cents, asked.schema.overage_cents],
    [3650, 750],
  );

  const answered = await answer(setup, groceryTime, asked.id, {
    action: "placed",
    total_cents: 0,
  });
  assert.equal(answered.status, 200);
  assert.equal(stateOf(database, groceryId), "placed");
});

const lateResult = () => ({
  mutation_id: firstClaim,
  result: {
    kind: "placed",
    total_cents: 3650,
    out_of_pocket_cents: 1150,
    external_order_id: "example-1003",
  },
});

test("a late placed result over the allowance on an uncertain intent replaces the open question", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, groceryId } = setup;
  setup.setNow(groceryTime);
  await confirmedGrocery(setup);
  await claim(setup, groceryId);
  // The window closing with no result leaves the intent uncertain with its first question.
  const closedAt = new Date("2026-01-06T11:30:00.000Z");
  const clock = { now: () => closedAt };
  await createOrderWindowCloseJob({
    database,
    clock,
    questionKinds: createOrderQuestionKinds({ clock }),
  }).run({ signal: new AbortController().signal });
  const first = firstQuestion(database, groceryId);
  assert.equal(first.kind, "order_uncertain");
  assert.equal(first.schema.placed_total_cents, null);

  setup.setNow("2026-01-06T11:31:00.000Z");
  const reply = await agent("report_order_result", {
    ...lateResult(),
    intent_id: groceryId,
  });
  assert.deepEqual([reply.applied, reply.state], [true, "uncertain"]);
  assert.equal(
    questionsFor(database, groceryId, "answered").at(-1)?.id,
    first.id,
  );
  const open = questionsFor(database, groceryId);
  assert.deepEqual(
    open.map((question) => [question.kind, question.schema.placed_total_cents]),
    [["order_uncertain", 3650]],
  );
});

for (const [action, state, total] of [
  ["placed", "placed", 3000],
  ["not_placed", "failed", undefined],
  ["abandoned", "cancelled", undefined],
] as const)
  test(`answering an uncertain order ${action} makes it ${state}`, async (context) => {
    const setup = await withIntents(context);
    const { database, groceryId } = setup;
    await placedOverAllowance(setup);
    const asked = firstQuestion(database, groceryId);
    const reply = await answer(setup, groceryTime, asked.id, {
      action,
      ...(total === undefined ? {} : { total_cents: total }),
    });
    assert.equal(reply.status, 200);
    assert.equal(stateOf(database, groceryId), state);
    assert.deepEqual(questionsFor(database, groceryId), []);
    assert.deepEqual(
      database
        .prepare(
          "SELECT resolution, resolved_total_cents, resolve_mutation_id FROM plan_order_claims WHERE intent_id = ?",
        )
        .get(groceryId),
      {
        resolution: action,
        resolved_total_cents: total ?? null,
        resolve_mutation_id: null,
      },
    );
  });

test("Placed without a total is rejected and leaves the intent uncertain with its question open", async (context) => {
  const setup = await withIntents(context);
  const { database, groceryId } = setup;
  await placedOverAllowance(setup);
  const asked = firstQuestion(database, groceryId);
  const reply = await answer(setup, groceryTime, asked.id, "placed");
  assert.deepEqual(
    [reply.status, reply.body.error.code],
    [400, "invalid_answer"],
  );
  assert.equal(stateOf(database, groceryId), "uncertain");
  assert.equal(firstQuestion(database, groceryId).id, asked.id);
});

test("an agent cannot answer an uncertain-order question and another person cannot see or answer it", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, memberAgent, member, groceryId } = setup;
  await placedOverAllowance(setup);
  const asked = firstQuestion(database, groceryId);
  assert.deepEqual(
    await agent("answer_question", {
      id: asked.id,
      answer: { action: "abandoned" },
    }),
    { error: "person_only" },
  );
  assert.equal(
    (await answer(setup, groceryTime, asked.id, "abandoned", member)).status,
    404,
  );
  assert.deepEqual((await memberAgent("list_questions", {})).questions, []);
  assert.equal(stateOf(database, groceryId), "uncertain");
});

test("a restaurant cart's question carries the meal, and only its owner can read it", async (context) => {
  const { database, admin, member, setNow, agent, lunchId } =
    await withIntents(context);
  database.exec(`
    INSERT INTO restaurants (id, user_id, source, source_id, name)
      VALUES (1, ${admin.user.id}, 'example', 'r1', 'Example Grill');
    INSERT INTO restaurant_items (id, user_id, restaurant_id, source_id, name, first_seen, last_seen)
      VALUES (1, ${admin.user.id}, 1, 'i1', 'Bowl', '${lunchTime}', '${lunchTime}');
    INSERT INTO restaurant_item_variants (user_id, item_id, variant)
      VALUES (${admin.user.id}, 1, '');
  `);
  setNow(lunchTime);
  const reference = { restaurant_item_id: 1, restaurant_variant: "" };
  await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(reference),
  });
  const question = firstQuestion(database, lunchId);
  assert.equal(question.prompt, "Place this Example Grill order for $21.00?");
  const expected = { name: "Example Grill", item: "Bowl", nutrition: null };
  assert.deepEqual(question.schema.restaurant, expected);
  const cart_id = question.schema.cart_id as number;
  const read = (user_id: number) =>
    selectCartRestaurant(database, { user_id, cart_id }).length;
  assert.deepEqual([read(admin.user.id), read(member.user.id)], [1, 0]);
});

const leftOut = (name: string, reason = "no_match") => ({
  name,
  quantity: "2",
  reason,
});

test("left-out lines are asked about, stay with the cart, and only another set of them asks again", async (context) => {
  const setup = await withIntents(context);
  const { database, agent, memberAgent, lunchId, groceryId } = setup;
  setup.setNow(lunchTime);
  assert.deepEqual(
    await agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart({ unmatched_lines: [leftOut("oat milk")] }),
    }),
    { error: "unmatched_lines_on_lunch" },
  );
  setup.setNow(groceryTime);
  const unmatched_lines = [
    leftOut("oat milk"),
    leftOut("sample tea", "size_unclear"),
  ];
  const report = (lines: object[]) =>
    reportGrocery(setup, groceryCart({ unmatched_lines: lines }));
  assert.equal((await report(unmatched_lines)).state, "awaiting_confirm");
  const asked = firstQuestion(database, groceryId);
  assert.equal(
    asked.prompt,
    "Place this order for $9.00? Not in the cart: oat milk (2), sample tea (2).",
  );
  const same = await report([
    leftOut("sample tea"),
    leftOut("oat milk", "refused_by_store"),
  ]);
  assert.equal(same.changed, false);
  // Items and total are unchanged, so only the left-out set can make this another cart.
  const other = await report([leftOut("oat milk"), leftOut("sample jam")]);
  assert.deepEqual([other.changed, other.reason], [true, "needs_confirmation"]);
  assert.notEqual(firstQuestion(database, groceryId).id, asked.id);
  await report(unmatched_lines);
  const again = firstQuestion(database, groceryId);
  await answer(setup, groceryTime, again.id, "yes");
  const due = await agent("list_due_orders", {});
  assert.deepEqual(
    (due.orders as { cart: { unmatched_lines: object[] } }[])[0]?.cart
      .unmatched_lines,
    unmatched_lines,
  );
  const claimed = await claim(setup, groceryId);
  assert.deepEqual(
    (claimed.claim as { cart: { unmatched_lines: object[] } }).cart
      .unmatched_lines,
    unmatched_lines,
  );
  const changed = await agent("report_order_result", {
    intent_id: groceryId,
    mutation_id: firstClaim,
    result: {
      kind: "cart_changed",
      cart: groceryCart({
        total_cents: 3600,
        unmatched_lines: "abcdefg"
          .split("")
          .map((key) => leftOut(`item ${key}`)),
      }),
    },
  });
  assert.equal(changed.reason, "over_limit");
  assert.match(
    firstQuestion(database, groceryId).prompt,
    /Not in the cart: item a \(2\), .*item e \(2\) and 2 more\.$/,
  );
  assert.deepEqual((await memberAgent("list_questions", {})).questions, []);
});
