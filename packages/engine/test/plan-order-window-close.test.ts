import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { createOrderWindowCloseJob } from "../src/plan/order-window-close.ts";
import { test } from "./support/hang-ceiling.ts";
import { groceryCart, lunchCart, withIntents } from "./support/plan-orders.ts";

const claimId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const stateOf = (database: Database, id: number) =>
  database
    .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
    .pluck()
    .get(id);
const openQuestion = (database: Database, userId: number, intentId: number) =>
  (
    database
      .prepare(
        "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'confirm_order', ?, 'Example', '{}', 'open', '2026-01-01T00:00:10.000Z') RETURNING id",
      )
      .get(userId, String(intentId)) as { id: number }
  ).id;
const questionStatus = (database: Database, id: number) =>
  database.prepare("SELECT status FROM questions WHERE id = ?").pluck().get(id);

/** The job on a clock the test steps, as the setup's own clock is not exposed. */
function closeJob(setup: Awaited<ReturnType<typeof withIntents>>) {
  let current = new Date("2026-01-01T00:00:10.000Z");
  const job = createOrderWindowCloseJob({
    database: setup.database,
    clock: { now: () => current },
  });
  return async (when: string) => {
    current = new Date(when);
    setup.setNow(when);
    return job.run({ signal: new AbortController().signal });
  };
}

test("once the window closes the job cancels an approved lunch and supersedes its question, and a placing intent becomes uncertain", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, agent, lunchId, groceryId } = setup;
  const run = closeJob(setup);

  const lunchStart = "2026-01-05T10:30:00.000Z";
  setup.setNow(lunchStart);
  const reported = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(),
  });
  assert.equal(reported.state, "awaiting_confirm");
  const question = openQuestion(database, admin.user.id, lunchId);

  await run("2026-01-05T11:29:59.999Z");
  assert.deepEqual(
    [stateOf(database, lunchId), questionStatus(database, question)],
    ["awaiting_confirm", "open"],
  );
  assert.equal(await run("2026-01-05T11:30:00.000Z"), "order_windows_closed:1");
  assert.deepEqual(
    [stateOf(database, lunchId), questionStatus(database, question)],
    ["cancelled", "answered"],
  );

  setup.setNow("2026-01-06T10:30:00.000Z");
  const cart = await agent("report_order_cart", {
    intent_id: groceryId,
    ...groceryCart(),
  });
  assert.equal(cart.state, "claimable");
  const claimed = await agent("claim_order", {
    intent_id: groceryId,
    mutation_id: claimId,
  });
  assert.equal(claimed.state, "placing");
  assert.equal(await run("2026-01-06T11:29:59.999Z"), "order_windows_closed:0");
  assert.equal(stateOf(database, groceryId), "placing");
  assert.equal(await run("2026-01-06T11:30:00.000Z"), "order_windows_closed:1");
  assert.equal(stateOf(database, groceryId), "uncertain");
});
