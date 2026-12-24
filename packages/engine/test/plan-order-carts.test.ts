import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { remainingOnDay } from "../src/plan/order-budget.ts";
import { moveIntent } from "../src/plan/order-lifecycle.ts";
import { windowOpenNow } from "../src/plan/order-window.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  day,
  groceryCart,
  lunchCart,
  rowCount,
  withIntents,
} from "./support/plan-orders.ts";

test("a lunch cart report is refused before its window and then leaves the intent short of placing", async (context) => {
  const {
    database,
    setNow,
    agent,
    lunchId: intentId,
  } = await withIntents(context);
  setNow("2026-01-05T09:00:00.000Z");
  assert.deepEqual(
    await agent("report_order_cart", { intent_id: intentId, ...lunchCart() }),
    { error: "order_window_closed" },
  );
  assert.equal(rowCount(database, "plan_order_carts"), 0);

  setNow("2026-01-05T10:30:00.000Z");
  const reported = await agent("report_order_cart", {
    intent_id: intentId,
    ...lunchCart(),
  });
  assert.deepEqual(
    [reported.state, reported.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  const stored = database
    .prepare("SELECT total_cents, cleared_at FROM plan_order_carts")
    .all();
  assert.deepEqual(stored, [{ total_cents: 2100, cleared_at: null }]);
  assert.equal(
    (
      database
        .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
        .get(intentId) as { state: string }
    ).state,
    "awaiting_confirm",
  );

  const repeated = await agent("report_order_cart", {
    intent_id: intentId,
    ...lunchCart(),
  });
  assert.equal(repeated.state, "awaiting_confirm");
  assert.equal(rowCount(database, "plan_order_carts"), 1);
});

test("a different cart after the first was cleared still needs a new answer", async (context) => {
  const { database, setNow, agent, groceryId } = await withIntents(context);
  setNow("2026-01-06T10:30:00.000Z");
  const first = await agent("report_order_cart", {
    intent_id: groceryId,
    ...groceryCart(),
  });
  assert.deepEqual(
    [first.state, first.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  database.exec(
    "UPDATE plan_order_carts SET cleared_at = '2026-01-06T10:31:00.000Z'; UPDATE plan_order_intents SET state = 'approved' WHERE purpose = 'groceries'",
  );
  const different = await agent("report_order_cart", {
    intent_id: groceryId,
    ...groceryCart({
      items: [{ name: "Rice", quantity: "2", price_cents: 900 }],
    }),
  });
  assert.deepEqual(
    [different.state, different.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  assert.equal(rowCount(database, "plan_order_carts"), 2);
});

const intentRow = (database: Database, id: number) =>
  database
    .prepare(
      "SELECT id, user_id, state, changed_after_approval, cancelled_at FROM plan_order_intents WHERE id = ?",
    )
    .get(id) as {
    id: number;
    user_id: number;
    state: string;
    changed_after_approval: number;
    cancelled_at: string | null;
  };
const openQuestion = (
  database: Database,
  userId: number,
  subject: number,
  kind: string,
) =>
  (
    database
      .prepare(
        "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, ?, ?, 'Example', '{}', 'open', '2026-01-01T00:00:10.000Z') RETURNING id",
      )
      .get(userId, kind, String(subject)) as { id: number }
  ).id;
const questionStatuses = (database: Database, ids: number[]) =>
  ids.map(
    (id) =>
      (
        database
          .prepare("SELECT status FROM questions WHERE id = ?")
          .get(id) as { status: string }
      ).status,
  );
const at = "2026-01-05T10:40:00.000Z";

test("the writer supersedes the siblings of an answered question, never the answered one", async (context) => {
  const { database, admin, lunchId, groceryId } = await withIntents(context);
  const userId = admin.user.id;
  database
    .prepare(
      "UPDATE plan_order_intents SET state = 'awaiting_confirm' WHERE id = ?",
    )
    .run(lunchId);
  const answered = openQuestion(database, userId, lunchId, "order_over_limit");
  const sibling = openQuestion(database, userId, lunchId, "confirm_order");
  const other = openQuestion(database, userId, groceryId, "confirm_order");
  moveIntent(database, intentRow(database, lunchId), {
    event: "approve_once",
    to: "claimable",
    at,
    answeringQuestionId: answered,
  });
  assert.deepEqual(questionStatuses(database, [answered, sibling, other]), [
    "open",
    "answered",
    "open",
  ]);
  assert.equal(
    (
      database
        .prepare("SELECT answer FROM questions WHERE id = ?")
        .get(sibling) as { answer: string | null }
    ).answer,
    null,
  );
  moveIntent(database, intentRow(database, lunchId), {
    event: "cancel",
    to: "cancelled",
    at,
  });
  assert.deepEqual(questionStatuses(database, [answered, other]), [
    "answered",
    "open",
  ]);
  assert.equal(intentRow(database, lunchId).cancelled_at, at);
});

test("the writer sets the change mark on a change, keeps it on a failed report, clears it on week approval and the cart on a return to approved", async (context) => {
  const { database, admin, groceryId } = await withIntents(context);
  const move = (event: string, to: string) =>
    moveIntent(database, intentRow(database, groceryId), {
      event,
      to: to as "approved",
      at,
    });
  const state = () => intentRow(database, groceryId);
  move("change_intent", "approved");
  assert.deepEqual(
    [state().state, state().changed_after_approval],
    ["approved", 1],
  );
  database.exec("UPDATE plan_order_intents SET state = 'unapproved'");
  move("week_approval", "approved");
  assert.equal(state().changed_after_approval, 0);
  database
    .prepare(
      "UPDATE plan_order_intents SET changed_after_approval = 1, state = 'placing' WHERE id = ?",
    )
    .run(groceryId);
  database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 900, 0, 900, ?)",
    )
    .run(admin.user.id, groceryId, at);
  move("report_failed", "approved");
  assert.deepEqual(
    [state().state, state().changed_after_approval],
    ["approved", 1],
  );
  assert.equal(
    database.prepare("SELECT cleared_at FROM plan_order_carts").pluck().get(),
    at,
  );
});

test("a job-style cancel of an unapproved intent in a submitted week leaves the week alone", async (context) => {
  const { database, groceryId } = await withIntents(context);
  database.exec(
    "UPDATE plan_order_intents SET state = 'unapproved'; UPDATE plan_weeks SET state = 'submitted'",
  );
  const week = () =>
    database.prepare("SELECT state, revision FROM plan_weeks").get();
  const before = week();
  moveIntent(database, intentRow(database, groceryId), {
    event: "window_closes",
    to: "cancelled",
    at,
  });
  assert.deepEqual(week(), before);
});

test("a changed cart supersedes the open question and an identical report or reworded reason writes nothing", async (context) => {
  const { database, admin, setNow, agent, lunchId } =
    await withIntents(context);
  setNow("2026-01-05T10:30:00.000Z");
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  const question = openQuestion(
    database,
    admin.user.id,
    lunchId,
    "confirm_order",
  );
  await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ over_limit_reason: "bundle deal" }),
  });
  assert.deepEqual(questionStatuses(database, [question]), ["open"]);
  assert.equal(rowCount(database, "plan_order_carts"), 1);
  const changed = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 2200 }),
  });
  assert.deepEqual(
    [changed.state, changed.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  assert.deepEqual(questionStatuses(database, [question]), ["answered"]);
  assert.deepEqual(
    database
      .prepare(
        "SELECT total_cents, cleared_at IS NULL AS current FROM plan_order_carts ORDER BY id",
      )
      .all(),
    [
      { total_cents: 2100, current: 0 },
      { total_cents: 2200, current: 1 },
    ],
  );
});

test("a cart over what other intents left is over the limit, and a resolved total counts in place of the driver's", async (context) => {
  const { database, admin, setNow, agent, lunchId, groceryId } =
    await withIntents(context);
  database
    .prepare(
      "UPDATE plan_order_intents SET day = ?, state = 'placed' WHERE id = ?",
    )
    .run(day, groceryId);
  setNow("2026-01-05T10:30:00.000Z");
  const owner = admin.user.id;
  const cart = database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 2200, 0, 2200, ?) RETURNING id",
    )
    .pluck()
    .get(owner, groceryId, at);
  const claim = database
    .prepare(
      "INSERT INTO plan_order_claims (user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, window_end, claimed_at, result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, result_at) VALUES (?, ?, ?, ?, 'Work', 'work', ?, ?, 'placed', 2100, 0, 0, 'ext-1', ?) RETURNING id",
    )
    .pluck()
    .get(owner, groceryId, cart, crypto.randomUUID(), at, at, at);
  const over = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 900 }),
  });
  assert.deepEqual(
    [over.reason, over.out_of_pocket_cents],
    ["over_limit", 500],
  );
  database
    .prepare(
      "UPDATE plan_order_claims SET resolution = 'placed', resolved_total_cents = 2000, resolved_at = ? WHERE id = ?",
    )
    .run(at, claim);
  const resolved = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 899 }),
  });
  assert.deepEqual(
    [resolved.reason, resolved.out_of_pocket_cents],
    ["needs_confirmation", 399],
  );
  const payer = {
    id: database.prepare("SELECT id FROM plan_payers").pluck().get() as number,
    daily_cents: 2500,
  };
  database.exec("DELETE FROM plan_order_claims");
  assert.throws(
    () => remainingOnDay(database, owner, payer, day, lunchId),
    /without a total/,
  );
});

function seedRestaurantItem(
  database: Database,
  userId: number,
  variants = [""],
  key = "1",
) {
  const restaurant = database
    .prepare(
      "INSERT INTO restaurants (user_id, source, source_id, name) VALUES (?, 'example', ?, 'Example Grill') RETURNING id",
    )
    .pluck()
    .get(userId, `r${userId}-${key}`);
  const item = database
    .prepare(
      "INSERT INTO restaurant_items (user_id, restaurant_id, source_id, name, first_seen, last_seen) VALUES (?, ?, ?, 'Chicken bowl', ?, ?) RETURNING id",
    )
    .pluck()
    .get(userId, restaurant, `i${key}`, at, at) as number;
  for (const variant of variants)
    database
      .prepare(
        "INSERT INTO restaurant_item_variants (user_id, item_id, variant) VALUES (?, ?, ?)",
      )
      .run(userId, item, variant);
  return item;
}

test("a restaurant item is stored for the owner's lunch and refused on groceries or for another owner", async (context) => {
  const { database, admin, member, setNow, agent, lunchId, groceryId } =
    await withIntents(context);
  const ownItem = seedRestaurantItem(database, admin.user.id);
  const otherItem = seedRestaurantItem(database, member.user.id);
  const reference = (item: number) => ({
    restaurant_item_id: item,
    restaurant_variant: "",
  });
  setNow("2026-01-05T10:30:00.000Z");
  assert.deepEqual(
    await agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(reference(otherItem)),
    }),
    { error: "restaurant_item_not_found" },
  );
  const unpaired = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ restaurant_item_id: ownItem }),
  });
  assert.match(unpaired.error ?? "", /Invalid input/);
  assert.equal(
    (
      await agent("report_order_cart", {
        intent_id: lunchId,
        ...lunchCart(reference(ownItem)),
      })
    ).state,
    "awaiting_confirm",
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT restaurant_item_id AS item, restaurant_variant AS variant FROM plan_order_carts",
      )
      .all(),
    [{ item: ownItem, variant: "" }],
  );
  setNow("2026-01-06T10:30:00.000Z");
  assert.deepEqual(
    await agent("report_order_cart", {
      intent_id: groceryId,
      ...groceryCart(reference(ownItem)),
    }),
    { error: "restaurant_item_on_groceries" },
  );
});

test("another owner's intent is not found, and an intent past the cart rows is refused", async (context) => {
  const { database, setNow, agent, memberAgent, lunchId } =
    await withIntents(context);
  setNow("2026-01-05T10:30:00.000Z");
  assert.deepEqual(
    await memberAgent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(),
    }),
    { error: "not_found" },
  );
  assert.equal(rowCount(database, "plan_order_carts"), 0);
  database
    .prepare("UPDATE plan_order_intents SET state = 'placing' WHERE id = ?")
    .run(lunchId);
  assert.deepEqual(
    await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() }),
    { error: "order_transition_not_allowed" },
  );
});

test("a window is open from its start to just before its end, and a stored window that cannot map is closed", () => {
  const person = { timezone: "UTC", day_start_hour: 4 };
  const open = (now: string, start = 600, end = 690) =>
    windowOpenNow(person, day, start, end, new Date(now));
  assert.deepEqual(
    [
      open("2026-01-05T09:59:59.999Z"),
      open("2026-01-05T10:00:00.000Z"),
      open("2026-01-05T11:29:59.999Z"),
      open("2026-01-05T11:30:00.000Z"),
    ],
    [false, true, true, false],
  );
  assert.equal(open("2026-01-05T10:30:00.000Z", 210, 270), false);
});

test("one current cart per intent, a claim only on its own intent's cart, and one placement per intent", async (context) => {
  const { database, admin, lunchId, groceryId } = await withIntents(context);
  const owner = admin.user.id;
  const cart = (intent: number) =>
    database
      .prepare(
        "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 100, 0, 100, ?) RETURNING id",
      )
      .pluck()
      .get(owner, intent, at) as number;
  const lunchCartId = cart(lunchId);
  assert.throws(() => cart(lunchId), /UNIQUE/);
  const claim = (intent: number, cartId: number, placed = false) =>
    database
      .prepare(
        `INSERT INTO plan_order_claims (user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, window_end, claimed_at${placed ? ", result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, result_at" : ""}) VALUES (?, ?, ?, ?, 'Work', 'work', ?, ?${placed ? ", 'placed', 100, 0, 0, 'ext', ?" : ""})`,
      )
      .run(
        owner,
        intent,
        cartId,
        crypto.randomUUID(),
        at,
        at,
        ...(placed ? [at] : []),
      );
  assert.throws(() => claim(groceryId, lunchCartId), /FOREIGN KEY/);
  claim(lunchId, lunchCartId, true);
  assert.throws(() => claim(lunchId, lunchCartId, true), /UNIQUE/);
});

test("a catalog item with no variant row takes its empty variant, and a named variant must exist", async (context) => {
  const { database, admin, setNow, agent, lunchId } =
    await withIntents(context);
  const bare = seedRestaurantItem(database, admin.user.id, []);
  setNow("2026-01-05T10:30:00.000Z");
  const named = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ restaurant_item_id: bare, restaurant_variant: "Large" }),
  });
  assert.deepEqual(named, { error: "restaurant_item_not_found" });
  const reported = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ restaurant_item_id: bare, restaurant_variant: "" }),
  });
  assert.equal(reported.state, "awaiting_confirm");
  assert.deepEqual(
    database
      .prepare("SELECT variant FROM restaurant_item_variants WHERE item_id = ?")
      .all(bare),
    [{ variant: "" }],
  );
});

test("an item or variant marked gone is refused as not found and no empty variant is inserted for a gone item", async (context) => {
  const { database, admin, setNow, agent, lunchId } =
    await withIntents(context);
  const named = seedRestaurantItem(database, admin.user.id, ["", "Large"]);
  const bare = seedRestaurantItem(database, admin.user.id, [], "2");
  setNow("2026-01-05T10:30:00.000Z");
  const reference = (item: number, variant: string) =>
    agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart({ restaurant_item_id: item, restaurant_variant: variant }),
    });
  const gone = "2026-01-01T00:00:00.000Z";
  database
    .prepare(
      "UPDATE restaurant_item_variants SET gone_at = ? WHERE variant = 'Large'",
    )
    .run(gone);
  assert.deepEqual(await reference(named, "Large"), {
    error: "restaurant_item_not_found",
  });
  database
    .prepare("UPDATE restaurant_items SET gone_at = ? WHERE id IN (?, ?)")
    .run(gone, named, bare);
  for (const [item, variant] of [
    [named, ""],
    [bare, ""],
  ] as const)
    assert.deepEqual(await reference(item, variant), {
      error: "restaurant_item_not_found",
    });
  assert.equal(rowCount(database, "plan_order_carts"), 0);
  assert.deepEqual(
    database
      .prepare("SELECT item_id FROM restaurant_item_variants WHERE item_id = ?")
      .all(bare),
    [],
  );
});

test("a grocery cart needs confirmation with auto order on or off, and after a change", async (context) => {
  const { database, setNow, agent, groceryId } = await withIntents(context);
  setNow("2026-01-06T10:30:00.000Z");
  const cases = [
    ["auto order on", "UPDATE plan_settings SET auto_order = 1"],
    ["auto order off", "UPDATE plan_settings SET auto_order = 0"],
    [
      "changed after approval",
      "UPDATE plan_order_intents SET changed_after_approval = 1",
    ],
  ];
  for (const [label, change] of cases) {
    database.exec(
      "DELETE FROM plan_order_cart_items; DELETE FROM plan_order_carts; UPDATE plan_settings SET auto_order = 1; UPDATE plan_order_intents SET changed_after_approval = 0, state = 'approved'",
    );
    database.exec(change as string);
    const reported = await agent("report_order_cart", {
      intent_id: groceryId,
      ...groceryCart(),
    });
    assert.deepEqual(
      [reported.state, reported.reason],
      ["awaiting_confirm", "needs_confirmation"],
      label,
    );
  }
});
