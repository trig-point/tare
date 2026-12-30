import assert from "node:assert/strict";
import { createLunchQuestionJob } from "../src/plan/lunch-question.ts";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  lunchSetup,
  tossUpDay,
  wednesday,
  workPayer,
} from "./support/lunch-question.ts";
import { json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Lunch = Awaited<ReturnType<typeof lunchSetup>>;
const open = "2026-01-07T10:00:00.000Z";
const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

const yes = (lunch: Lunch, id: number, person = lunch.admin) =>
  json(person, "/api/questions/answer", { id, answer: { action: "yes" } });
const setCap = (lunch: Lunch, cents: number) =>
  lunch.database
    .prepare("UPDATE plan_payers SET daily_cents = ? WHERE user_id = ?")
    .run(cents, lunch.admin.user.id);
const budgetUse = (lunch: Lunch) =>
  lunch.database
    .prepare(
      "SELECT budget_use FROM plan_week_days WHERE user_id = ? AND day = ?",
    )
    .pluck()
    .get(lunch.admin.user.id, wednesday);
const intents = (lunch: Lunch, person = lunch.admin) =>
  lunch.database
    .prepare(
      "SELECT purpose, day, (SELECT name FROM plan_payers WHERE id = payer_id) AS payer, start_minute, end_minute, estimate_cents, state, changed_after_approval, created_at FROM plan_order_intents WHERE user_id = ?",
    )
    .all(person.user.id) as Record<string, string | number | null>[];
const week = (lunch: Lunch) =>
  lunch.database
    .prepare("SELECT state, revision FROM plan_weeks WHERE user_id = ?")
    .get(lunch.admin.user.id);

/** A planned lunch container placed on the toss-up Wednesday. */
async function withContainer(lunch: Lunch) {
  const planned = await lunch.batch({
    week_revision: lunch.weekRevision(lunch.admin),
  });
  assert.equal(planned.status, 201);
  const placed = await json(lunch.admin, "/api/plan/slot", {
    food_id: planned.body.batch.food_id,
    position: 0,
    day: wednesday,
    week_revision: lunch.weekRevision(lunch.admin),
  });
  assert.equal(placed.status, 201);
  lunch.approve(lunch.admin);
  const item = placed.body.item.id as number;
  const container = () =>
    lunch.database
      .prepare(
        "SELECT revision, planned_item_id FROM prep_containers WHERE planned_item_id IS ? OR id = (SELECT min(id) FROM prep_containers WHERE user_id = ?)",
      )
      .get(item, lunch.admin.user.id) as {
      revision: number;
      planned_item_id: number | null;
    };
  const itemState = () =>
    lunch.database
      .prepare("SELECT state FROM planned_items WHERE id = ?")
      .pluck()
      .get(item);
  return { item, container, itemState, linked: container() };
}

test("one run at window open raises one question and a second run returns it", async (context) => {
  const lunch = await lunchSetup(context);
  lunch.at(open);
  const first = lunch.tick();
  assert.ok(first);
  assert.equal(first.kind, "order_lunch_today");
  assert.equal(first.subject_ref, wednesday);
  const second = lunch.tick();
  assert.equal(second?.id, first.id);
  assert.deepEqual(
    lunch.questions().map(({ id, status }) => [id, status]),
    [[first.id, "open"]],
  );
  const extras = JSON.parse(first.answer_schema);
  assert.deepEqual(
    [
      extras.day,
      extras.window_start,
      extras.window_end,
      extras.estimate_cents,
      extras.payer,
    ],
    [wednesday, "10:00", "11:30", 2000, "Work"],
  );
  assert.deepEqual(extras.properties.action.enum, ["yes", "no"]);
});

test("nothing is raised before the window starts or once it ends", async (context) => {
  const lunch = await lunchSetup(context);
  for (const instant of [
    "2026-01-07T09:59:00.000Z",
    "2026-01-07T11:30:00.000Z",
  ]) {
    lunch.at(instant);
    assert.equal(lunch.tick(), null);
  }
  assert.deepEqual(lunch.questions(), []);
});

test("an over-budget day raises nothing, one question once capacity frees, and a later cut leaves it open", async (context) => {
  const lunch = await lunchSetup(context);
  setCap(lunch, 1500);
  for (const minute of ["00", "01", "02"]) {
    lunch.at(`2026-01-07T10:${minute}:00.000Z`);
    assert.equal(lunch.tick(), null);
  }
  assert.deepEqual(lunch.questions(), []);
  setCap(lunch, 2500);
  const raised = lunch.tick();
  assert.ok(raised);
  assert.equal(lunch.tick()?.id, raised.id);
  assert.equal(lunch.questions().length, 1);
  setCap(lunch, 1500);
  assert.equal(lunch.tick(), null);
  assert.equal(lunch.questions()[0]?.status, "open");
});

test("Yes creates the approved intent, makes the day a lunch day and releases the container", async (context) => {
  const lunch = await lunchSetup(context);
  const planned = await withContainer(lunch);
  lunch.at(open);
  const question = lunch.tick();
  assert.ok(question);
  const before = { week: week(lunch), container: planned.linked };
  const answered = await yes(lunch, question.id);
  assert.deepEqual(answered, {
    status: 200,
    body: { id: question.id, status: "answered" },
  });
  assert.deepEqual(intents(lunch), [
    {
      purpose: "lunch",
      day: wednesday,
      payer: "Work",
      start_minute: 600,
      end_minute: 690,
      estimate_cents: 2000,
      state: "approved",
      changed_after_approval: 1,
      created_at: open,
    },
  ]);
  assert.equal(budgetUse(lunch), "lunch");
  assert.equal(planned.itemState(), "skipped");
  assert.deepEqual(planned.container(), {
    revision: before.container.revision + 1,
    planned_item_id: null,
  });
  assert.deepEqual(week(lunch), before.week);
  const approvals = lunch.database
    .prepare("SELECT count(*) FROM questions WHERE kind = 'approve_week'")
    .pluck()
    .get();
  assert.equal(approvals, 0);
  assert.equal(lunch.tick(), null);
});

test("a planned lunch with no container stays planned after Yes", async (context) => {
  const lunch = await lunchSetup(context);
  const soup = lunch.database
    .prepare("SELECT id FROM foods WHERE name = 'Example soup'")
    .pluck()
    .get();
  const placed = await json(lunch.admin, "/api/plan/slot", {
    food_id: soup,
    needs_buying: false,
    position: 0,
    day: wednesday,
    week_revision: lunch.weekRevision(lunch.admin),
  });
  assert.equal(placed.status, 201);
  lunch.approve(lunch.admin);
  lunch.at(open);
  const question = lunch.tick();
  assert.ok(question);
  assert.equal((await yes(lunch, question.id)).status, 200);
  assert.equal(intents(lunch).length, 1);
  const state = lunch.database
    .prepare("SELECT state FROM planned_items WHERE id = ?")
    .pluck()
    .get(placed.body.item.id);
  assert.equal(state, "planned");
});

for (const [label, rejectAt, cut] of [
  ["a payer cap cut", open, true],
  [
    "the window ending before the job closes it",
    "2026-01-07T11:30:00.000Z",
    false,
  ],
] as const)
  test(`a rejected Yes after ${label} closes the question and keeps the plan`, async (context) => {
    const lunch = await lunchSetup(context);
    const planned = await withContainer(lunch);
    lunch.at(open);
    const question = lunch.tick();
    assert.ok(question);
    if (cut) setCap(lunch, 1500);
    lunch.at(rejectAt);
    assert.deepEqual(
      await yes(lunch, question.id),
      refused(409, "order_superseded"),
    );
    const [closed] = lunch.questions();
    assert.deepEqual(
      [closed?.status, closed?.answer],
      ["answered", '{"action":"yes"}'],
    );
    assert.deepEqual(intents(lunch), []);
    assert.equal(budgetUse(lunch), "toss_up");
    assert.equal(planned.itemState(), "planned");
    assert.deepEqual(planned.container(), planned.linked);
    if (cut) {
      setCap(lunch, 2500);
      lunch.at("2026-01-07T10:05:00.000Z");
    }
    assert.equal(lunch.tick(), null);
    assert.equal(lunch.questions().length, 1);
  });

test("No closes the question with no writes and nothing is raised again", async (context) => {
  const lunch = await lunchSetup(context);
  const planned = await withContainer(lunch);
  lunch.at(open);
  const question = lunch.tick();
  assert.ok(question);
  const before = week(lunch);
  const answered = await json(lunch.admin, "/api/questions/answer", {
    id: question.id,
    answer: { action: "no" },
  });
  assert.equal(answered.status, 200);
  assert.deepEqual(intents(lunch), []);
  assert.deepEqual(week(lunch), before);
  assert.equal(planned.itemState(), "planned");
  assert.deepEqual(planned.container(), planned.linked);
  assert.equal(lunch.tick(), null);
  assert.equal(lunch.questions().length, 1);
});

for (const [label, change, instant] of [
  ["an ended window", false, "2026-01-07T11:30:00.000Z"],
  ["a day start that moves the day", true, "2026-01-07T10:30:00.000Z"],
  ["a day start that splits the window", true, "2026-01-07T11:10:00.000Z"],
  ["an earlier day", false, "2026-01-08T10:00:00.000Z"],
] as const)
  test(`${label} closes the open question with no answer`, async (context) => {
    const lunch = await lunchSetup(context);
    lunch.at(open);
    const question = lunch.tick();
    assert.ok(question);
    if (change)
      lunch.database
        .prepare("UPDATE users SET day_start_hour = 11 WHERE id = ?")
        .run(lunch.admin.user.id);
    lunch.at(instant);
    assert.equal(lunch.tick(), null);
    const [closed] = lunch.questions();
    assert.deepEqual([closed?.status, closed?.answer], ["answered", null]);
  });

test("set_plan_day closes the question on a real change only", async (context) => {
  const lunch = await lunchSetup(context);
  lunch.at(open);
  const change = async (body: object) => {
    const saved = await lunch.setDay(lunch.admin, body);
    assert.equal(saved.status, 200);
    lunch.approve(lunch.admin);
  };
  const first = lunch.tick();
  assert.ok(first);
  await change(tossUpDay);
  assert.equal(lunch.questions()[0]?.status, "open");
  await change({ free: true });
  assert.deepEqual(
    [lunch.questions()[0]?.status, lunch.questions()[0]?.answer],
    ["answered", null],
  );
  assert.deepEqual(
    await yes(lunch, first.id),
    refused(409, "already_answered"),
  );
  await change({ free: false });
  await change({
    window: { start: "10:00", end: "11:00" },
    estimate_cents: 1800,
  });
  const next = lunch.tick();
  assert.ok(next);
  assert.notEqual(next.id, first.id);
  const extras = JSON.parse(next.answer_schema);
  assert.deepEqual([extras.window_end, extras.estimate_cents], ["11:00", 1800]);
  await change({
    window: { start: "10:00", end: "11:30" },
    estimate_cents: 2000,
  });
  assert.equal(lunch.questions().at(-1)?.status, "answered");
});

test("set_day_type closes the question only when the template changes", async (context) => {
  const lunch = await lunchSetup(context);
  const post = (path: string, body: object) => json(lunch.admin, path, body);
  const template = lunch.database
    .prepare("SELECT id FROM day_templates WHERE user_id = ?")
    .pluck()
    .get(lunch.admin.user.id);
  const sameTemplate = await post("/api/plan/day-types", {
    action: "create",
    name: "Same template",
    template_id: template,
  });
  const other = await post("/api/plan/templates", {
    action: "create",
    name: "Other day",
    slots: [{ name: "All day", start_minute: 0, end_minute: 1440, share: 100 }],
  });
  const otherType = await post("/api/plan/day-types", {
    action: "create",
    name: "Other type",
    template_id: other.body.template.id,
  });
  lunch.at(open);
  assert.ok(lunch.tick());
  const choose = (type: { body: { day_type: { id: number } } }) =>
    post("/api/plan/day-type", {
      day_type_id: type.body.day_type.id,
      day: wednesday,
    });
  assert.equal((await choose(sameTemplate)).status, 200);
  assert.equal(lunch.questions()[0]?.status, "open");
  assert.equal((await choose(otherType)).status, 200);
  assert.deepEqual(
    [lunch.questions()[0]?.status, lunch.questions()[0]?.answer],
    ["answered", null],
  );
});

test("a free toss-up day and an unapproved week get no question", async (context) => {
  const lunch = await lunchSetup(context);
  lunch.at(open);
  lunch.database
    .prepare("UPDATE plan_weeks SET state = 'draft' WHERE user_id = ?")
    .run(lunch.admin.user.id);
  assert.equal(lunch.tick(), null);
  lunch.approve(lunch.admin);
  const free = await lunch.setDay(lunch.admin, { free: true });
  assert.equal(free.status, 200);
  lunch.approve(lunch.admin);
  assert.equal(lunch.tick(), null);
  assert.deepEqual(lunch.questions(), []);
});

test("an agent token cannot answer and the question stays open", async (context) => {
  const { app, database: store, admin } = await twoUsers(context, "access");
  insertAgentToken(store, {
    client_id: "example-lunch-agent",
    user_id: admin.user.id,
    name: "Example",
    created_at: auth.issuedAt.toISOString(),
  });
  const id = store
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'order_lunch_today', ?, 'Order lunch today? It fits the plan.', '{}', 'open', '2026-01-03T12:00:00.000Z') RETURNING id",
    )
    .pluck()
    .get(admin.user.id, wednesday) as number;
  const headers = auth.assertionHeader(
    await auth.signAccessToken({ sub: "", common_name: "example-lunch-agent" }),
  );
  await auth.rejection(
    await app.request("/api/questions/answer", {
      method: "POST",
      headers,
      body: JSON.stringify({ id, answer: { action: "yes" } }),
    }),
    403,
    "person_only",
  );
  assert.equal(
    store.prepare("SELECT status FROM questions WHERE id = ?").pluck().get(id),
    "open",
  );
});

test("two people in different timezones are isolated across the job, answers and set_plan_day", async (context) => {
  const lunch = await lunchSetup(context);
  const { member, database: store } = lunch;
  await planDay(store, member, "Asia/Kolkata");
  const payer = {
    ...workPayer,
    windows: [{ start: "15:30", end: "17:00" }],
  };
  assert.equal(
    (await json(member, "/api/plan/settings", { payers: [payer] })).status,
    200,
  );
  assert.equal(
    (await json(member, "/api/plan/weeks", { start: "2026-01-04" })).status,
    201,
  );
  const memberDay = await json(member, "/api/plan/weeks/day", {
    day: wednesday,
    revision: lunch.weekRevision(member),
    ...tossUpDay,
    window: { start: "15:30", end: "17:00" },
  });
  assert.equal(memberDay.status, 200);
  lunch.approve(member);
  const job = createLunchQuestionJob({
    database: store,
    clock: lunch.clock,
    questionKinds: lunch.questionKinds,
  });
  lunch.at(open);
  assert.equal(
    await job.run({ signal: new AbortController().signal }),
    "lunch_questions_checked",
  );
  const [adminQuestion] = lunch.questions();
  const [memberQuestion] = lunch.questions(member);
  assert.ok(adminQuestion && memberQuestion);
  assert.equal((await lunch.setDay(lunch.admin, { free: true })).status, 200);
  assert.deepEqual(
    [lunch.questions()[0]?.status, lunch.questions(member)[0]?.status],
    ["answered", "open"],
  );
  assert.deepEqual(
    await yes(lunch, memberQuestion.id, lunch.admin),
    refused(404, "not_found"),
  );
  assert.equal((await yes(lunch, memberQuestion.id, member)).status, 200);
  assert.deepEqual(intents(lunch), []);
  assert.deepEqual(
    intents(lunch, member).map((intent) => [
      intent.day,
      intent.payer,
      intent.start_minute,
      intent.end_minute,
    ]),
    [[wednesday, "Work", 930, 1020]],
  );
});
