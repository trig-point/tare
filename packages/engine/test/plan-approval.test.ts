import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";
import {
  answer,
  approveAnswer,
  assertReturnedToDraft,
  questionRow,
  seedSubmitted,
  weekRow,
} from "./support/week-approval.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

const workPayer = {
  name: "Work",
  daily_cents: 2500,
  weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  windows: [{ start: "10:00", end: "11:30" }],
  delivery: "work",
  channels: ["groceries", "lunch"],
};

async function call(
  person: Requester,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await person.request(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
const failure = (status: number, code: string) => [status, { error: { code } }];
const groceries = (revision: number, day: string) => ({
  day,
  revision,
  purpose: "groceries",
  payer: "Work",
  window: { start: "10:00", end: "11:30" },
  lines: [
    { name: "Rice", quantity: "1", estimate_cents: 500, freshness: "staple" },
  ],
});

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  const soup = await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  for (const person of [users.admin, users.member]) {
    const saved = await call(person, "POST", "/api/plan/settings", {
      payers: [workPayer],
    });
    assert.equal(saved.status, 200);
    assert.equal(
      (await call(person, "POST", "/api/plan/weeks", { start: "2025-12-28" }))
        .status,
      201,
    );
    assert.equal(
      (await call(person, "POST", "/api/plan/weeks", { start: "2026-01-04" }))
        .status,
      201,
    );
  }
  const revisionOf = (person: Requester, weekStart: string) =>
    users.database
      .prepare(
        "SELECT revision FROM plan_weeks WHERE user_id = ? AND start_day = ?",
      )
      .pluck()
      .get(person.user.id, weekStart) as number;
  const addIntent = async (person: Requester, day: string) => {
    const added = await call(
      person,
      "POST",
      "/api/plan/orders",
      groceries(revisionOf(person, "2026-01-04"), day),
    );
    assert.equal(added.status, 201);
    return added.body.intent.id as number;
  };
  return { ...users, soup, revisionOf, addIntent };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const intentState = (database: Database, id: number) =>
  database
    .prepare(
      "SELECT state, changed_after_approval AS changed FROM plan_order_intents WHERE id = ?",
    )
    .get(id) as { state: string; changed: number };
const count = (
  database: Database,
  table: string,
  where = "1",
  ...params: number[]
) =>
  database
    .prepare(`SELECT COUNT(*) FROM ${table} WHERE ${where}`)
    .pluck()
    .get(...params);

const writers: Record<
  string,
  (context: Setup) => Promise<{
    seeded: { weekId: number; questionId: number };
    status: number;
    expected: number;
  }>
> = {
  "plan_slot with a day": async ({ admin, database, soup }) => {
    const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
    const { status } = await call(admin, "POST", "/api/plan/slot", {
      position: 1,
      food_id: soup,
      needs_buying: false,
      day: "2026-01-07",
      week_revision: seeded.revision,
    });
    return { seeded, status, expected: 201 };
  },
  "plan_slot without a day": async ({ admin, database, soup }) => {
    const seeded = seedSubmitted(database, admin.user.id, "2025-12-28");
    const { status } = await call(admin, "POST", "/api/plan/slot", {
      position: 1,
      food_id: soup,
      needs_buying: false,
    });
    return { seeded, status, expected: 201 };
  },
  set_day_type: async ({ admin, database }) => {
    const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
    const dayType = database
      .prepare("SELECT id FROM day_types WHERE user_id = ?")
      .pluck()
      .get(admin.user.id);
    const { status } = await call(admin, "POST", "/api/plan/day-type", {
      day_type_id: dayType,
      day: "2026-01-07",
    });
    return { seeded, status, expected: 200 };
  },
  set_plan_day: async ({ admin, database }) => {
    const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
    const { status, body } = await call(admin, "POST", "/api/plan/weeks/day", {
      day: "2026-01-06",
      revision: seeded.revision,
      budget_use: "groceries",
    });
    assert.equal(body.week.state, "draft");
    return { seeded, status, expected: 200 };
  },
  add_order_intent: async ({ admin, database, revisionOf }) => {
    const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
    const { status } = await call(
      admin,
      "POST",
      "/api/plan/orders",
      groceries(revisionOf(admin, "2026-01-04"), "2026-01-06"),
    );
    return { seeded, status, expected: 201 };
  },
  change_order_intent: async ({ admin, database, revisionOf, addIntent }) => {
    const intent = await addIntent(admin, "2026-01-06");
    const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
    const { status } = await call(admin, "POST", "/api/plan/orders/change", {
      intent_id: intent,
      revision: revisionOf(admin, "2026-01-04"),
      lines: groceries(1, "2026-01-06").lines,
    });
    return { seeded, status, expected: 200 };
  },
  cancel_order_intent: async ({ admin, database, revisionOf, addIntent }) => {
    const intent = await addIntent(admin, "2026-01-06");
    const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
    const { status } = await call(admin, "POST", "/api/plan/orders/cancel", {
      intent_id: intent,
      revision: revisionOf(admin, "2026-01-04"),
    });
    return { seeded, status, expected: 200 };
  },
};

for (const [name, write] of Object.entries(writers))
  test(`${name} returns a submitted week to draft and supersedes its question`, async (context) => {
    const users = await setup(context);
    const { seeded, status, expected } = await write(users);
    assert.equal(status, expected);
    await assertReturnedToDraft(users.database, users.admin, seeded);
  });

test("a write supersedes only its own week's approval question", async (context) => {
  const { admin, member, database, soup } = await setup(context);
  const target = seedSubmitted(database, admin.user.id, "2026-01-04");
  const otherWeek = seedSubmitted(database, admin.user.id, "2025-12-28");
  const insertQuestion = database.prepare(
    "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, ?, ?, 'Example', '{}', 'open', '2026-01-03T12:00:00.000Z') RETURNING id",
  );
  const sameRefOtherPerson = insertQuestion
    .pluck()
    .get(member.user.id, "approve_week", String(target.weekId)) as number;
  const sameRefOtherKind = insertQuestion
    .pluck()
    .get(admin.user.id, "recipe_draft", String(target.weekId)) as number;
  const planned = await call(admin, "POST", "/api/plan/slot", {
    position: 1,
    food_id: soup,
    needs_buying: false,
    day: "2026-01-07",
    week_revision: target.revision,
  });
  assert.equal(planned.status, 201);
  assert.equal(questionRow(database, target.questionId).status, "answered");
  for (const id of [otherWeek.questionId, sameRefOtherPerson, sameRefOtherKind])
    assert.equal(questionRow(database, id).status, "open");
});

test("changes_requested and approved weeks keep their state and note through a write", async (context) => {
  const { admin, database, soup, revisionOf } = await setup(context);
  const weekId = database
    .prepare("SELECT id FROM plan_weeks WHERE user_id = ? AND start_day = ?")
    .pluck()
    .get(admin.user.id, "2026-01-04") as number;
  for (const [position, state] of [
    [0, "changes_requested"],
    [1, "approved"],
  ] as const) {
    database
      .prepare("UPDATE plan_weeks SET state = ?, change_note = ? WHERE id = ?")
      .run(state, "less rice", weekId);
    const planned = await call(admin, "POST", "/api/plan/slot", {
      position,
      food_id: soup,
      needs_buying: false,
      day: "2026-01-07",
      week_revision: revisionOf(admin, "2026-01-04"),
    });
    assert.equal(planned.status, 201);
    assert.deepEqual(
      [weekRow(database, weekId).state, weekRow(database, weekId).change_note],
      [state, "less rice"],
    );
  }
});

test("a no-op plan_slot and a day template save leave a submitted week submitted", async (context) => {
  const { admin, database, soup, revisionOf } = await setup(context);
  const slot = (revision: number, current?: { id: number; revision: number }) =>
    call(admin, "POST", "/api/plan/slot", {
      position: 1,
      food_id: soup,
      needs_buying: false,
      day: "2026-01-07",
      week_revision: revision,
      ...(current && { item_id: current.id, revision: current.revision }),
    });
  const first = await slot(revisionOf(admin, "2026-01-04"));
  assert.equal(first.status, 201);
  const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
  const repeated = await slot(seeded.revision, first.body.item);
  assert.equal(repeated.status, 200);
  const template = database
    .prepare("SELECT id FROM day_templates WHERE user_id = ?")
    .pluck()
    .get(admin.user.id);
  const saved = await call(admin, "POST", "/api/plan/templates", {
    action: "update",
    id: template,
    name: "Renamed day",
    slots: [{ name: "Meal", start_minute: 0, end_minute: 1440, share: 100 }],
  });
  assert.equal(saved.status, 200);
  assert.equal(weekRow(database, seeded.weekId).state, "submitted");
  assert.equal(questionRow(database, seeded.questionId)?.status, "open");
});

test("Approve covers every unapproved intent, copies the submit limits and replays by mutation id", async (context) => {
  const { admin, database, addIntent, revisionOf } = await setup(context);
  const monday = await addIntent(admin, "2026-01-05");
  const thursday = await addIntent(admin, "2026-01-08");
  const dropped = await addIntent(admin, "2026-01-06");
  const cancelled = await call(admin, "POST", "/api/plan/orders/cancel", {
    intent_id: dropped,
    revision: revisionOf(admin, "2026-01-04"),
  });
  assert.equal(cancelled.status, 200);
  const seeded = seedSubmitted(database, admin.user.id, "2026-01-04", {
    protein: 120.5,
    kcal: 1999.5,
  });
  // Settings saved after the submit do not change what the approval records.
  await call(admin, "POST", "/api/plan/settings", { protein_floor_g: 150 });
  const mutation = crypto.randomUUID();
  const first = await answer(admin, seeded.questionId, approveAnswer(mutation));
  const body = await first.json();
  assert.equal(first.status, 200);
  const expected = {
    id: database
      .prepare("SELECT id FROM plan_week_approvals WHERE mutation_id = ?")
      .pluck()
      .get(mutation) as number,
    revision: seeded.revision,
    covered_intent_ids: [monday, thursday].sort((left, right) => left - right),
  };
  assert.deepEqual(body.approval, expected);
  assert.deepEqual(
    database
      .prepare(
        "SELECT revision, protein_floor_g, kcal_ceiling FROM plan_week_approvals",
      )
      .all(),
    [
      {
        revision: seeded.revision,
        protein_floor_g: 120.5,
        kcal_ceiling: 1999.5,
      },
    ],
  );
  assert.deepEqual(weekRow(database, seeded.weekId), {
    state: "approved",
    change_note: null,
    revision: seeded.revision,
  });
  for (const id of [monday, thursday])
    assert.deepEqual(intentState(database, id), {
      state: "approved",
      changed: 0,
    });
  assert.equal(intentState(database, dropped)?.state, "cancelled");

  const retry = await answer(
    admin,
    seeded.questionId,
    approveAnswer(mutation.toUpperCase()),
  );
  assert.deepEqual(
    [retry.status, await retry.json()],
    [200, { id: seeded.questionId, status: "answered", approval: expected }],
  );
  assert.equal(count(database, "plan_week_approvals"), 1);
  assert.equal(count(database, "plan_week_approval_intents"), 2);

  for (const other of [approveAnswer(), { action: "change", note: "No" }]) {
    const refused = await answer(admin, seeded.questionId, other);
    assert.deepEqual(
      [refused.status, await refused.json()],
      failure(409, "already_answered"),
    );
  }
  // A later add and edit mark themselves, keep the week approved, and leave the receipt alone.
  const late = await addIntent(admin, "2026-01-07");
  assert.deepEqual(intentState(database, late), {
    state: "approved",
    changed: 1,
  });
  const edited = await call(admin, "POST", "/api/plan/orders/change", {
    intent_id: monday,
    revision: weekRow(database, seeded.weekId).revision,
    lines: groceries(1, "2026-01-05").lines,
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(intentState(database, monday), {
    state: "approved",
    changed: 1,
  });
  assert.equal(weekRow(database, seeded.weekId).state, "approved");
  assert.equal(count(database, "questions", "status = 'open'"), 0);
  const again = await answer(admin, seeded.questionId, approveAnswer(mutation));
  assert.deepEqual((await again.json()).approval, expected);
  // A stored Approve whose receipt belongs to another week does not replay.
  const otherWeek = database
    .prepare("SELECT id FROM plan_weeks WHERE user_id = ? AND start_day = ?")
    .pluck()
    .get(admin.user.id, "2025-12-28");
  const foreign = database
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, answer, created_at, answered_at) VALUES (?, 'approve_week', ?, 'Approve this week?', '{}', 'answered', ?, '2026-01-03T12:00:00.000Z', '2026-01-03T12:00:00.000Z') RETURNING id",
    )
    .pluck()
    .get(
      admin.user.id,
      String(otherWeek),
      JSON.stringify({ action: "approve", mutation_id: mutation }),
    ) as number;
  const crossed = await answer(admin, foreign, approveAnswer(mutation));
  assert.deepEqual(
    [crossed.status, await crossed.json()],
    failure(409, "already_answered"),
  );
});

test("a mutation id used on another week conflicts and leaves the question open", async (context) => {
  const { admin, database } = await setup(context);
  const mutation = crypto.randomUUID();
  const older = seedSubmitted(database, admin.user.id, "2025-12-28");
  assert.equal(
    (await answer(admin, older.questionId, approveAnswer(mutation))).status,
    200,
  );
  const newer = seedSubmitted(database, admin.user.id, "2026-01-04");
  const conflict = await answer(
    admin,
    newer.questionId,
    approveAnswer(mutation),
  );
  assert.deepEqual(
    [conflict.status, await conflict.json()],
    failure(409, "mutation_conflict"),
  );
  assert.equal(questionRow(database, newer.questionId)?.status, "open");
  assert.equal(weekRow(database, newer.weekId).state, "submitted");
});

test("Change stores the note and refuses a blank or oversized one", async (context) => {
  const { admin, database } = await setup(context);
  const seeded = seedSubmitted(database, admin.user.id, "2026-01-04");
  for (const note of ["   ", "x".repeat(501)]) {
    const rejected = await answer(admin, seeded.questionId, {
      action: "change",
      note,
    });
    assert.deepEqual(
      [rejected.status, await rejected.json()],
      failure(400, "invalid_answer"),
    );
  }
  assert.equal(questionRow(database, seeded.questionId)?.status, "open");
  assert.equal(weekRow(database, seeded.weekId).state, "submitted");
  const changed = await answer(admin, seeded.questionId, {
    action: "change",
    note: "  less rice on Monday  ",
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(weekRow(database, seeded.weekId), {
    state: "changes_requested",
    change_note: "less rice on Monday",
    revision: seeded.revision,
  });
  const retry = await answer(admin, seeded.questionId, {
    action: "change",
    note: "less rice on Monday",
  });
  assert.deepEqual(
    [retry.status, await retry.json()],
    failure(409, "already_answered"),
  );
});

test("an answer for a week that is not submitted at the question's revision is stale and leaves the question open", async (context) => {
  const { admin, database } = await setup(context);
  const noRecord = seedSubmitted(database, admin.user.id, "2026-01-04", null);
  const stale = seedSubmitted(database, admin.user.id, "2025-12-28");
  database
    .prepare("UPDATE plan_weeks SET revision = revision + 1 WHERE id = ?")
    .run(stale.weekId);
  for (const seeded of [noRecord, stale])
    for (const value of [approveAnswer(), { action: "change", note: "No" }]) {
      const refused = await answer(admin, seeded.questionId, value);
      assert.deepEqual(
        [refused.status, await refused.json()],
        failure(409, "stale_revision"),
      );
      assert.equal(questionRow(database, seeded.questionId)?.status, "open");
    }
  assert.equal(count(database, "plan_week_approvals"), 0);
});

test("Approve and Change still apply once the week has ended", async (context) => {
  const { admin, database, setNow } = await setup(context);
  const approved = seedSubmitted(database, admin.user.id, "2025-12-28");
  const changed = seedSubmitted(database, admin.user.id, "2026-01-04");
  setNow("2026-01-20T12:00:00.000Z");
  assert.equal(
    (await answer(admin, approved.questionId, approveAnswer())).status,
    200,
  );
  assert.equal(
    (
      await answer(admin, changed.questionId, {
        action: "change",
        note: "Late",
      })
    ).status,
    200,
  );
  assert.deepEqual(
    [
      weekRow(database, approved.weekId).state,
      weekRow(database, changed.weekId).state,
    ],
    ["approved", "changes_requested"],
  );
});

test("an agent token cannot answer or replay an answered approval", async (context) => {
  const setupAccess = await twoUsers(context, "access");
  const { database, admin } = setupAccess;
  insertAgentToken(database, {
    client_id: "example-approval-agent",
    user_id: admin.user.id,
    name: "Example",
    created_at: auth.issuedAt.toISOString(),
  });
  const headers = auth.assertionHeader(
    await auth.signAccessToken({
      sub: "",
      common_name: "example-approval-agent",
    }),
  );
  const mutation = crypto.randomUUID();
  const stored = JSON.stringify({ action: "approve", mutation_id: mutation });
  const ids = (["approve_week", "recipe_draft"] as const).map(
    (kind) =>
      database
        .prepare(
          "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, answer, created_at, answered_at) VALUES (?, ?, '1', 'Example', '{}', 'answered', ?, '2026-01-03T12:00:00.000Z', '2026-01-03T12:00:00.000Z') RETURNING id",
        )
        .pluck()
        .get(
          admin.user.id,
          kind,
          kind === "approve_week" ? stored : '{"action":"approve"}',
        ) as number,
  );
  const agent = (id: number, value: unknown) =>
    setupAccess.app.request("/api/questions/answer", {
      method: "POST",
      headers,
      body: JSON.stringify({ id, answer: value }),
    });
  await auth.rejection(
    await agent(ids[0] as number, approveAnswer(mutation)),
    403,
    "person_only",
  );
  // A kind without the replay hook answers an identical retry as before.
  const identical = await answer(admin, ids[1] as number, {
    action: "approve",
  });
  assert.deepEqual(
    [identical.status, await identical.json()],
    failure(409, "already_answered"),
  );
});

test("each person's questions, approvals and intents stay separate", async (context) => {
  const { admin, member, database, addIntent } = await setup(context);
  const adminIntent = await addIntent(admin, "2026-01-05");
  const mine = seedSubmitted(database, admin.user.id, "2026-01-04");
  const theirs = seedSubmitted(database, member.user.id, "2026-01-04");
  const mutation = crypto.randomUUID();
  const crossed = await answer(
    member,
    mine.questionId,
    approveAnswer(mutation),
  );
  assert.deepEqual(
    [crossed.status, await crossed.json()],
    failure(404, "not_found"),
  );
  assert.deepEqual(
    (await call(member, "GET", "/api/questions")).body.questions.map(
      (row: { id: number }) => row.id,
    ),
    [theirs.questionId],
  );
  assert.equal(
    (await answer(admin, mine.questionId, approveAnswer(mutation))).status,
    200,
  );
  // The same mutation id is free for another person.
  const own = await answer(member, theirs.questionId, approveAnswer(mutation));
  assert.deepEqual((await own.json()).approval.covered_intent_ids, []);
  assert.deepEqual(
    [admin, member].map((person) => [
      count(database, "plan_week_approvals", "user_id = ?", person.user.id),
      count(
        database,
        "plan_week_approval_intents",
        "user_id = ?",
        person.user.id,
      ),
    ]),
    [
      [1, 1],
      [1, 0],
    ],
  );
  assert.equal(intentState(database, adminIntent)?.state, "approved");
});

test("a meal action leaves a submitted week submitted", async (context) => {
  const { admin, database, soup } = await setup(context);
  const planned = await call(admin, "POST", "/api/plan/slot", {
    position: 1,
    food_id: soup,
    needs_buying: false,
  });
  assert.equal(planned.status, 201);
  const seeded = seedSubmitted(database, admin.user.id, "2025-12-28");
  const acted = await call(admin, "POST", "/api/plan/items/action", {
    item_id: planned.body.item.id,
    revision: planned.body.item.revision,
    action: "skip",
    mutation_id: crypto.randomUUID(),
  });
  assert.equal(acted.status, 200);
  assert.equal(weekRow(database, seeded.weekId).state, "submitted");
  assert.equal(questionRow(database, seeded.questionId).status, "open");
});
