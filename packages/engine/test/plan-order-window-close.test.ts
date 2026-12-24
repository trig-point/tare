import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { createOrderQuestionKinds } from "../src/inbound/questions.ts";
import {
  closeWindowsForPerson,
  createOrderWindowCloseJob,
} from "../src/plan/order-window-close.ts";
import { listPeople } from "../src/queries/home-assistant/list-people.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  groceryCart,
  lunchCart,
  memberLunch,
  withIntents,
} from "./support/plan-orders.ts";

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

/** The job on a clock the test steps, because the setup's clock is not exposed. */
function closeJob(setup: Awaited<ReturnType<typeof withIntents>>) {
  let current = new Date("2026-01-01T00:00:10.000Z");
  const job = createOrderWindowCloseJob({
    database: setup.database,
    clock: { now: () => current },
    questionKinds: createOrderQuestionKinds({ clock: { now: () => current } }),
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
  assert.equal(cart.state, "awaiting_confirm");
  database
    .prepare("UPDATE plan_order_intents SET state = 'claimable' WHERE id = ?")
    .run(groceryId);
  const claimed = await agent("claim_order", {
    intent_id: groceryId,
    mutation_id: claimId,
  });
  assert.equal(claimed.state, "placing");
  // The claim's stored end decides; a recomputed window would now end hours later.
  database
    .prepare("UPDATE users SET timezone = 'America/New_York' WHERE id = ?")
    .run(admin.user.id);
  assert.equal(await run("2026-01-06T11:29:59.999Z"), "order_windows_closed:0");
  assert.equal(stateOf(database, groceryId), "placing");
  assert.equal(await run("2026-01-06T11:30:00.000Z"), "order_windows_closed:1");
  assert.equal(stateOf(database, groceryId), "uncertain");
  const raised = database
    .prepare(
      "SELECT kind, answer_schema FROM questions WHERE subject_ref = ? AND status = 'open'",
    )
    .all(String(groceryId)) as { kind: string; answer_schema: string }[];
  assert.deepEqual(
    raised.map((question) => question.kind),
    ["order_uncertain"],
  );
  const extras = JSON.parse(raised[0]?.answer_schema ?? "{}");
  assert.deepEqual(
    [extras.placed_total_cents, extras.overage_cents, extras.delivery],
    [null, null, "work"],
  );
});

test("one person's close never moves another's, each judged in their own timezone", async (context) => {
  const setup = await withIntents(context);
  const { database, lunchId } = setup;
  const memberId = await memberLunch(setup, "America/New_York");
  const run = closeJob(setup);
  const states = () => [
    stateOf(database, lunchId),
    stateOf(database, memberId),
  ];

  // 11:30 UTC is past the admin's window and 6:30 AM for the member.
  assert.equal(await run("2026-01-05T11:30:00.000Z"), "order_windows_closed:1");
  assert.deepEqual(states(), ["cancelled", "approved"]);
  assert.equal(await run("2026-01-05T16:29:59.999Z"), "order_windows_closed:0");
  assert.equal(await run("2026-01-05T16:30:00.000Z"), "order_windows_closed:1");
  assert.deepEqual(states(), ["cancelled", "cancelled"]);
});

test("a cancel of an unapproved intent in a submitted week leaves the week's state and revision", async (context) => {
  const setup = await withIntents(context);
  const { database, lunchId } = setup;
  database.exec("UPDATE plan_order_intents SET state = 'unapproved'");
  database.exec("UPDATE plan_weeks SET state = 'submitted'");
  const week = () =>
    database.prepare("SELECT state, revision FROM plan_weeks").all();
  const before = week();
  assert.equal(
    await closeJob(setup)("2026-01-05T11:30:00.000Z"),
    "order_windows_closed:1",
  );
  assert.equal(stateOf(database, lunchId), "cancelled");
  assert.deepEqual(week(), before);
});

test("a window that no longer maps closes with its plan day, and one bad intent does not stop the rest", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, lunchId, groceryId } = setup;
  // 05:00 to 07:00 crosses the 06:00 day start, so it has no instants.
  database
    .prepare("UPDATE users SET day_start_hour = 6 WHERE id = ?")
    .run(admin.user.id);
  database
    .prepare(
      "UPDATE plan_order_intents SET start_minute = 300, end_minute = 420 WHERE id = ?",
    )
    .run(groceryId);
  // The lower id is the bad one: a placing intent with no claim cannot be judged.
  database
    .prepare("UPDATE plan_order_intents SET state = 'placing' WHERE id = ?")
    .run(lunchId);
  const run = closeJob(setup);
  await assert.rejects(
    run("2026-01-07T05:59:00.000Z"),
    /Order window close failed/,
  );
  assert.equal(stateOf(database, groceryId), "approved");
  await assert.rejects(
    run("2026-01-07T06:00:00.000Z"),
    /Order window close failed/,
  );
  assert.equal(stateOf(database, groceryId), "cancelled");
  assert.equal(stateOf(database, lunchId), "placing");
});

test("an intent that leaves the closable set before the re-read is skipped, not failed", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, lunchId } = setup;
  const person = listPeople(database).find(
    (candidate) => candidate.id === admin.user.id,
  );
  assert.ok(person);
  const racing = new Proxy(database, {
    get(target, property) {
      if (property === "transaction")
        return (callback: never) => {
          target
            .prepare(
              "UPDATE plan_order_intents SET state = 'cancelled', cancelled_at = '2026-01-05T11:00:00.000Z' WHERE id = ?",
            )
            .run(lunchId);
          return target.transaction(callback);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.deepEqual(
    closeWindowsForPerson(racing, person, new Date("2026-01-05T11:30:00.000Z")),
    { closed: 0, failed: 0 },
  );
  assert.equal(stateOf(database, lunchId), "cancelled");
});
