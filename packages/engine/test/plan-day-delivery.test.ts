import assert from "node:assert/strict";
import { assertionHeader, signAccessToken } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  day,
  groceryCart,
  lunchCart,
  memberLunch,
  withIntents,
  workPayer,
} from "./support/plan-orders.ts";

const home = {
  ...workPayer,
  name: "Home card",
  daily_cents: null as number | null,
  delivery: "home",
};
const route = "/api/plan/orders/day-delivery";
const windowOpens = "2026-01-05T10:30:00.000Z";
const beforeIt = "2026-01-01T00:00:10.000Z";
const labels = { payer: "Home card", delivery: "home" };
const dish = { restaurant_item_id: 1, restaurant_variant: "" };

/** Monday holds a lunch and groceries on the work payer in an approved week. */
async function approvedDay(
  context: Parameters<typeof withIntents>[0],
  payers: (typeof home)[] = [home],
) {
  const users = await withIntents(context);
  const { admin, database } = users;
  await call(admin, "POST", "/api/plan/settings", {
    payers: [workPayer, ...payers],
  });
  const revision = () =>
    database
      .prepare("SELECT revision FROM plan_weeks WHERE user_id = ?")
      .pluck()
      .get(admin.user.id) as number;
  const groceries = await call(admin, "POST", "/api/plan/orders", {
    day,
    revision: revision(),
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    lines: [
      { name: "Rice", quantity: "1", estimate_cents: 400, freshness: "staple" },
    ],
  });
  database.exec(
    "UPDATE plan_weeks SET state = 'approved'; UPDATE plan_order_intents SET state = 'approved'",
  );
  const move = (delivery: "home" | "work", payer?: string) =>
    call(admin, "POST", route, {
      day,
      revision: revision(),
      delivery,
      payer,
    });
  const rows = () =>
    database
      .prepare(
        `SELECT intent.id, intent.purpose, payer.name AS payer, intent.state
         FROM plan_order_intents intent JOIN plan_payers payer ON payer.id = intent.payer_id
         WHERE intent.user_id = ? AND intent.day = ? ORDER BY intent.id`,
      )
      .all(admin.user.id, day);
  const setState = (purpose: string, state: string) =>
    database
      .prepare(
        "UPDATE plan_order_intents SET state = @state, cancelled_at = iif(@state = 'cancelled', '2026-01-01T00:00:10.000Z', NULL) WHERE user_id = @user AND day = @day AND purpose = @purpose",
      )
      .run({ state, user: admin.user.id, day, purpose });
  const prompts = () =>
    database
      .prepare("SELECT prompt FROM questions ORDER BY id")
      .pluck()
      .all() as string[];
  return {
    ...users,
    mondayGroceryId: groceries.body.intent.id as number,
    move,
    rows,
    setState,
    prompts,
    revision,
  };
}

test("moving a day home keeps its ids, voids the work carts and takes only a labelled home report", async (context) => {
  const users = await approvedDay(context);
  const { database, agent, lunchId, mondayGroceryId, member, setNow } = users;
  await memberLunch(users);
  database.exec(`
    INSERT INTO restaurants (id, user_id, source, source_id, name) VALUES (1, ${users.admin.user.id}, 'example', 'r1', 'Sample Kitchen');
    INSERT INTO restaurant_items (id, user_id, restaurant_id, source_id, name, first_seen, last_seen)
      VALUES (1, ${users.admin.user.id}, 1, 'i1', 'Sample bowl', '${beforeIt}', '${beforeIt}');
    INSERT INTO restaurant_item_variants (user_id, item_id, variant) VALUES (${users.admin.user.id}, 1, '');
  `);
  const others = () =>
    database
      .prepare("SELECT * FROM plan_order_intents WHERE user_id = ?")
      .all(member.user.id);
  const untouched = others();

  setNow(windowOpens);
  await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(dish),
  });
  const claimable = await agent("report_order_cart", {
    intent_id: mondayGroceryId,
    ...groceryCart(),
  });
  assert.equal(claimable.state, "claimable");

  setNow(beforeIt);
  const before = users.revision();
  const moved = await users.move("home");
  assert.equal(moved.status, 200);
  assert.deepEqual(
    [moved.body.revision, moved.body.nothing_ordered, moved.body.lunch_payer],
    [before + 1, false, "Home card"],
  );
  assert.deepEqual(
    moved.body.moved.map((intent: Record<string, unknown>) => [
      intent.id,
      intent.payer,
      intent.delivery,
      intent.state,
      intent.changed_after_approval,
    ]),
    [
      [lunchId, "Home card", "home", "approved", true],
      [mondayGroceryId, "Home card", "home", "approved", true],
    ],
  );
  assert.deepEqual(
    database
      .prepare("SELECT count(*) FROM plan_order_carts WHERE cleared_at IS NULL")
      .pluck()
      .get(),
    0,
  );
  assert.deepEqual(others(), untouched);
  assert.equal(
    database
      .prepare("SELECT count(*) FROM questions WHERE status = 'open'")
      .pluck()
      .get(),
    0,
  );
  assert.ok(!users.prompts().includes("Approve this week?"));

  setNow(windowOpens);
  const report = (extra: Record<string, unknown>) =>
    agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(),
      ...extra,
    });
  assert.deepEqual(
    await agent("claim_order", {
      intent_id: mondayGroceryId,
      mutation_id: crypto.randomUUID(),
    }),
    { error: "order_transition_not_allowed" },
  );
  assert.deepEqual(await report({}), { error: "cart_payer_required" });
  assert.deepEqual(await report({ payer: "Work", delivery: "work" }), {
    error: "cart_payer_mismatch",
  });
  assert.equal((await report(labels)).state, "awaiting_confirm");
  assert.match(
    users.prompts().at(-1) as string,
    /Earlier dish: Sample Kitchen Sample bowl\.$/,
  );

  setNow(beforeIt);
  const back = await users.move("work");
  assert.deepEqual([back.status, back.body.moved.length], [200, 2]);
  setNow(windowOpens);
  assert.equal(
    (await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() }))
      .state,
    "awaiting_confirm",
  );
});

test("a day with an order under way is refused and a placed one stays", async (context) => {
  const users = await approvedDay(context);
  for (const state of ["placing", "uncertain"]) {
    users.setState("groceries", state);
    assert.deepEqual((await users.move("home")).body, {
      error: { code: "order_in_progress" },
    });
  }
  users.setState("groceries", "approved");
  users.setState("lunch", "placed");
  const moved = await users.move("home");
  assert.deepEqual(
    [
      moved.body.moved.map((intent: { id: number }) => intent.id),
      moved.body.stayed.map((intent: { id: number }) => intent.id),
      moved.body.lunch_payer,
    ],
    [[users.mondayGroceryId], [users.lunchId], null],
  );
  users.setState("groceries", "placed");
  assert.equal((await users.move("work")).body.error.code, "nothing_to_move");

  const token = await users.app.request(route, {
    method: "POST",
    headers: {
      ...assertionHeader(
        await signAccessToken({
          sub: "",
          common_name: "example-driver",
          exp: 4_000_000_000,
        }),
      ),
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: JSON.stringify({ day, revision: 1, delivery: "home" }),
  });
  assert.equal(token.status, 403);
});

test("the home payer must be unambiguous and within its daily amount, both ways", async (context) => {
  const small = { ...home, name: "Allowance", daily_cents: 2300 };
  const users = await approvedDay(context, []);
  const save = (...payers: object[]) =>
    call(users.admin, "POST", "/api/plan/settings", {
      payers: [workPayer, ...payers],
    });
  const refusal = async (delivery: "home" | "work", payer?: string) =>
    (await users.move(delivery, payer)).body.error?.code;
  const start = users.rows();
  assert.equal(await refusal("home"), "ask_agent_to_add_payer");
  await save(home, small);
  assert.equal(await refusal("home"), "payer_choice_required");
  assert.equal(await refusal("home", "Work"), "payer_choice_required");
  // Lunch and groceries total 2400, so the second order does not fit.
  assert.equal(await refusal("home", "allowance"), "day_budget_exceeded");
  assert.deepEqual(users.rows(), start);
  assert.equal((await users.move("home", "Home card")).status, 200);

  users.database
    .prepare(
      "UPDATE plan_order_intents SET estimate_cents = 2400 WHERE day = ? AND purpose = 'groceries'",
    )
    .run("2026-01-06");
  users.database.exec(
    "UPDATE plan_order_intents SET day = '2026-01-05' WHERE day = '2026-01-06'",
  );
  users.setState("groceries", "placed");
  const atHome = users.rows();
  assert.equal(await refusal("work"), "day_budget_exceeded");
  assert.deepEqual(users.rows(), atHome);
});

test("a day with no live order changes only its stored lunch payer", async (context) => {
  const users = await approvedDay(context);
  const { database } = users;
  users.setState("lunch", "cancelled");
  users.setState("groceries", "cancelled");
  database
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'order_lunch_today', ?, 'Order lunch today?', '{}', 'open', ?)",
    )
    .run(users.admin.user.id, day, beforeIt);
  const moved = await users.move("home");
  assert.deepEqual(
    [moved.body.moved, moved.body.nothing_ordered, moved.body.lunch_payer],
    [[], true, "Home card"],
  );
  assert.equal(
    database.prepare("SELECT status FROM questions").pluck().get(),
    "answered",
  );
  database
    .prepare(
      "UPDATE plan_week_days SET budget_use = 'groceries', lunch_payer_id = NULL, lunch_start_minute = NULL, lunch_end_minute = NULL, lunch_estimate_cents = NULL WHERE day = ?",
    )
    .run(day);
  assert.equal((await users.move("work")).body.error.code, "nothing_to_move");
});
