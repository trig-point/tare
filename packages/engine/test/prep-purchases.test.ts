import assert from "node:assert/strict";
import {
  assertionHeader,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json, pantryHarness } from "./support/pantry-fake.ts";
import { setup } from "./support/prep-batch.ts";

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

async function plannedBatch(
  context: Parameters<typeof setup>[0],
  mode: "access" | "fallback" = "fallback",
  harness?: Parameters<typeof setup>[2],
) {
  const users = await setup(context, mode, harness);
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  const batchId = planned.body.batch.id as number;
  const act = (action: string, body: object, person = users.admin) =>
    json(person, `/api/plan/batch/${action}`, {
      mutation_id: crypto.randomUUID(),
      ...body,
    });
  return { ...users, batchId, act };
}

test("cooking before buying writes nothing, even with bound pantry inputs", async (context) => {
  const harness = await pantryHarness(context, undefined, "fallback");
  const { admin, act, batchId, database, revision, rice } = await plannedBatch(
    context,
    "fallback",
    harness,
  );
  harness.bind("food", rice, 7);
  const food_id = database
    .prepare("SELECT food_id FROM prep_batches")
    .pluck()
    .get();
  assert.equal(
    (
      await json(admin, "/api/plan/slot", {
        food_id,
        position: 0,
        day: "2026-01-04",
        week_revision: revision(),
      })
    ).status,
    201,
  );
  const snapshot = () =>
    [
      "prep_batch_preps",
      "prep_containers",
      "planned_items",
      "pantry_requests",
      "prep_input_outcomes",
    ].map((table) => database.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  assert.deepEqual(
    await act("prepped", { batch_id: batchId }),
    refused(409, "batch_not_bought"),
  );
  assert.deepEqual(snapshot(), before);
});

test("an open draft batch can be bought, undone, bought again and cooked without an order or pantry", async (context) => {
  const { admin, act, batchId, database, revision } =
    await plannedBatch(context);
  const weekRevision = revision();
  const firstMutation = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  const read = async (path: string) => {
    const reply = await json(admin, `/api/plan/${path}/2026-01-04`);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.week.state, "draft");
    assert.equal(reply.body.week.revision, weekRevision);
    const [batch] = reply.body.batches;
    return { step: batch.step, bought: batch.bought };
  };
  assert.deepEqual(await read("week-context"), {
    step: "planned",
    bought: null,
  });
  const first = await act("bought", firstMutation);
  assert.equal(first.status, 201);
  assert.deepEqual(await act("bought", firstMutation), {
    status: 200,
    body: first.body,
  });
  const undo = { purchase_id: first.body.id, mutation_id: crypto.randomUUID() };
  assert.equal((await act("bought/undo", undo)).status, 200);
  const old = await act("bought", firstMutation);
  assert.equal(old.status, 200);
  assert.ok(old.body.taken_back_at);
  assert.deepEqual(await read("week-view"), { step: "planned", bought: null });
  const second = await act("bought", { batch_id: batchId });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.id, first.body.id);
  assert.equal((await act("bought/undo", undo)).status, 200);
  const bought = { id: second.body.id, source: "person", at: second.body.at };
  for (const path of ["week-view", "week-context"])
    assert.deepEqual(await read(path), { step: "bought", bought });
  assert.deepEqual(
    await act("bought/undo", { ...undo, purchase_id: second.body.id }),
    refused(409, "mutation_conflict"),
  );
  assert.deepEqual(
    await act("bought/undo", { purchase_id: first.body.id }),
    refused(409, "purchase_already_taken_back"),
  );
  const cook = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  assert.equal((await act("prepped", cook)).status, 201);
  assert.deepEqual(await read("week-view"), { step: "cooked", bought });
  assert.deepEqual(
    await act("bought/undo", { purchase_id: second.body.id }),
    refused(409, "batch_already_prepped"),
  );
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "batch_already_prepped"),
  );
  database
    .prepare("DELETE FROM prep_batch_purchases WHERE batch_id = ?")
    .run(batchId);
  assert.deepEqual(await read("week-context"), {
    step: "cooked",
    bought: null,
  });
  assert.equal((await act("prepped", cook)).status, 200);
});

test("confirmation refuses another person's batch, conflicts, closed weeks and empty batches", async (context) => {
  const { act, batchId, database, member, setNow } =
    await plannedBatch(context);
  const body = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  assert.deepEqual(
    await act("bought", body, member),
    refused(404, "batch_not_found"),
  );
  const first = await act("bought", body);
  assert.equal(first.status, 201);
  assert.deepEqual(
    await act("bought/undo", { purchase_id: first.body.id }, member),
    refused(404, "purchase_not_found"),
  );
  assert.deepEqual(
    await act("bought", { ...body, batch_id: batchId + 1 }),
    refused(409, "mutation_conflict"),
  );
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "batch_already_bought"),
  );
  database
    .prepare(
      "UPDATE prep_containers SET state = 'discarded' WHERE batch_id = ?",
    )
    .run(batchId);
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "no_containers_to_prep"),
  );
  setNow("2026-01-11T12:00:00.000Z");
  assert.deepEqual(
    await act("bought", { batch_id: batchId }),
    refused(409, "week_closed"),
  );
  assert.equal(
    (await act("bought/undo", { purchase_id: first.body.id })).status,
    200,
  );
});

test("an authenticated agent gets person_only and cannot undo", async (context) => {
  const users = await plannedBatch(context, "access");
  const { app, admin, batchId, act } = users;
  const client = await mcpSession(context, users, admin.user.id);
  const args = { batch_id: batchId, mutation_id: crypto.randomUUID() };
  const result = await client.callTool({
    name: "mark_batch_bought",
    arguments: args,
  });
  assert.equal(result.isError, true);
  assert.deepEqual(
    JSON.parse((result.content as { text: string }[])[0]?.text ?? ""),
    refused(403, "person_only").body,
  );

  const assertion = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const agentPost = async (path: string, body: object) => {
    const response = await app.request(path, {
      method: "POST",
      headers: assertion,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(
    await agentPost("/api/plan/batch/bought", args),
    refused(403, "person_only"),
  );
  const first = await act("bought", args);
  assert.equal(first.status, 201);
  assert.deepEqual(
    await agentPost("/api/plan/batch/bought/undo", {
      purchase_id: first.body.id,
      mutation_id: args.mutation_id,
    }),
    refused(403, "forbidden"),
  );
});

test("purchase and week context use the same placed grocery claim for the prep day", async (context) => {
  const users = await plannedBatch(context, "access");
  const { admin, member, app, database, act, batchId, count, revision } = users;
  const secondBatch = await users.batch({ week_revision: revision() });
  assert.equal(secondBatch.status, 201);
  const otherBatch = secondBatch.body.batch.id as number;
  const weekRevision = revision();
  const stamp = "2026-01-01T00:00:00.000Z";
  const insert = (sql: string, ...values: unknown[]) =>
    Number(database.prepare(sql).run(...values).lastInsertRowid);
  const payer = (userId: number) =>
    insert(
      "INSERT INTO plan_payers (user_id, name, weekday_mask, delivery, groceries, lunch) VALUES (?, 'Example payer', 127, 'home', 1, 1)",
      userId,
    );
  const ownerPayer = payer(admin.user.id);
  const memberPayer = payer(member.user.id);
  const seedOrder = (
    day: string,
    {
      purpose = "groceries",
      placed = true,
      unmatched = false,
      foreign = false,
      resolved = false,
      overLimit = false,
      olderClaim = false,
    } = {},
  ) => {
    const owner = foreign ? member.user.id : admin.user.id;
    const weekStart =
      day < "2025-12-28"
        ? "2025-12-21"
        : day < "2026-01-04"
          ? "2025-12-28"
          : "2026-01-04";
    database
      .prepare(
        "INSERT OR IGNORE INTO plan_weeks (user_id, start_day, created_at) VALUES (?, ?, ?)",
      )
      .run(owner, weekStart, stamp);
    database
      .prepare(
        "INSERT OR IGNORE INTO plan_week_days (user_id, week_id, day) SELECT user_id, id, ? FROM plan_weeks WHERE user_id = ? AND start_day = ?",
      )
      .run(day, owner, weekStart);
    const intent = insert(
      `INSERT INTO plan_order_intents (user_id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state, created_at)
       SELECT user_id, id, ?, ?, ?, 600, 660, 900, ?, ? FROM plan_weeks WHERE user_id = ? AND start_day = ?`,
      day,
      purpose,
      foreign ? memberPayer : ownerPayer,
      overLimit ? "uncertain" : placed ? "placed" : "approved",
      stamp,
      owner,
      weekStart,
    );
    if (!placed) return intent;
    const cart = (name: string, clearedAt: string | null) => {
      const cartId = insert(
        "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at, cleared_at) VALUES (?, ?, 900, 0, 900, ?, ?)",
        owner,
        intent,
        stamp,
        clearedAt,
      );
      database
        .prepare(
          "INSERT INTO plan_order_cart_items (user_id, cart_id, position, name, quantity, price_cents) VALUES (?, ?, 1, ?, '2 packs', 900)",
        )
        .run(owner, cartId, name);
      return cartId;
    };
    const claim = (cartId: number) =>
      insert(
        `INSERT INTO plan_order_claims (user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, window_end, claimed_at)
       VALUES (?, ?, ?, ?, 'Example payer', 'home', ?, ?)`,
        owner,
        intent,
        cartId,
        crypto.randomUUID(),
        stamp,
        stamp,
      );
    if (olderClaim) {
      const earlier = claim(cart("Example earlier claim line", stamp));
      database
        .prepare(
          "UPDATE plan_order_claims SET result_kind = 'failed', failure_reason = 'Example failure', result_at = ? WHERE id = ?",
        )
        .run(stamp, earlier);
    }
    const claimedCart = cart("Example claimed line", stamp);
    cart("Example other cart line", null);
    claim(claimedCart);
    if (resolved) {
      database
        .prepare(
          "UPDATE plan_order_claims SET resolution = 'placed', resolved_total_cents = 900, resolved_at = ? WHERE cart_id = ?",
        )
        .run(stamp, claimedCart);
    } else {
      database
        .prepare(
          "UPDATE plan_order_claims SET result_kind = 'placed', result_total_cents = 900, result_out_of_pocket_cents = 900, overage_cents = ?, external_order_id = 'example-order', result_at = ? WHERE cart_id = ?",
        )
        .run(overLimit ? 100 : 0, stamp, claimedCart);
    }
    if (unmatched)
      database
        .prepare(
          "INSERT INTO plan_order_cart_unmatched (user_id, cart_id, position, name, quantity, reason) VALUES (?, ?, 1, 'Missing sample', '1 bag', 'no_match')",
        )
        .run(owner, claimedCart);
    return intent;
  };

  const lunch = seedOrder("2025-12-29", { purpose: "lunch" });
  const unplaced = seedOrder("2025-12-30", { placed: false });
  const tooEarly = seedOrder("2025-12-27");
  const prepDay = seedOrder("2026-01-04");
  const foreign = seedOrder("2025-12-31", { foreign: true });
  const unmatched = seedOrder("2025-12-31", { unmatched: true });
  const overLimit = seedOrder("2026-01-02", { overLimit: true });
  const firstDay = seedOrder("2025-12-28", { olderClaim: true });
  const lastDay = seedOrder("2026-01-03", { resolved: true });
  const client = await mcpSession(context, users, admin.user.id);
  const headers = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const agentMark = async (body: object) => {
    const response = await app.request("/api/plan/batch/bought", {
      method: "POST",
      headers,
      body: JSON.stringify({
        batch_id: batchId,
        mutation_id: crypto.randomUUID(),
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  await context.test(
    "week context lists the previous week's placed carts",
    async () => {
      const week = await client.callTool({
        name: "read_week_context",
        arguments: { week_start: "2026-01-04" },
      });
      assert.notEqual(week.isError, true);
      const content = week.structuredContent;
      assert.ok(
        typeof content === "object" &&
          content !== null &&
          "placed_grocery_orders" in content,
      );
      const orders = content.placed_grocery_orders;
      assert.deepEqual(orders, [
        {
          order_intent_id: firstDay,
          day: "2025-12-28",
          has_unmatched_lines: false,
          items: [{ name: "Example claimed line", quantity: "2 packs" }],
        },
        {
          order_intent_id: unmatched,
          day: "2025-12-31",
          has_unmatched_lines: true,
          items: [{ name: "Example claimed line", quantity: "2 packs" }],
        },
        {
          order_intent_id: lastDay,
          day: "2026-01-03",
          has_unmatched_lines: false,
          items: [{ name: "Example claimed line", quantity: "2 packs" }],
        },
      ]);
    },
  );
  await context.test(
    "wrong orders and unmatched claims write no purchase",
    async () => {
      for (const order_intent_id of [
        lunch,
        unplaced,
        overLimit,
        tooEarly,
        prepDay,
        foreign,
      ]) {
        assert.deepEqual(
          await agentMark({ order_intent_id }),
          refused(409, "order_not_for_batch"),
        );
      }
      assert.deepEqual(
        await agentMark({ order_intent_id: unmatched }),
        refused(409, "order_lines_unmatched"),
      );
      assert.deepEqual(
        await act("bought", { batch_id: batchId, order_intent_id: unmatched }),
        refused(409, "order_lines_unmatched"),
      );
      assert.equal(count("prep_batch_purchases"), 0);
    },
  );
  await context.test(
    "agent and person receipts, replay, shared order and Undo",
    async () => {
      const mutation = {
        mutation_id: crypto.randomUUID(),
        order_intent_id: firstDay,
      };
      const first = await agentMark(mutation);
      assert.equal(first.status, 201);
      assert.equal(first.body.source, "plan_order");
      assert.equal(
        (await agentMark({ ...mutation, order_intent_id: lastDay })).body.error
          .code,
        "mutation_conflict",
      );
      assert.deepEqual(
        await agentMark({ order_intent_id: lunch }),
        refused(409, "batch_already_bought"),
      );
      const other = await agentMark({
        batch_id: otherBatch,
        order_intent_id: firstDay,
      });
      assert.equal(other.status, 201);
      assert.equal(
        (await act("bought/undo", { purchase_id: first.body.id })).status,
        200,
      );
      assert.deepEqual(
        await agentMark({ order_intent_id: firstDay }),
        refused(403, "person_only"),
      );
      const replay = await agentMark(mutation);
      assert.equal(replay.status, 200);
      assert.ok(replay.body.taken_back_at);
      assert.equal(count("prep_batch_purchases"), 2);
      const person = await act("bought", {
        batch_id: batchId,
        order_intent_id: lastDay,
      });
      assert.equal(person.status, 201);
      assert.equal(person.body.source, "plan_order");
      assert.equal(revision(), weekRevision);
    },
  );
});
