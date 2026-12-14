import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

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

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  const soup = await planDay(users.database, users.admin, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const started = await call(users.admin, "POST", "/api/plan/weeks", {
    start: "2026-01-04",
  });
  assert.equal(started.status, 201);
  return { ...users, soup, revision: started.body.week.revision as number };
}

/** The submit record is written by SQL until `submit_week` exists. */
function seedSubmitted(database: Database, userId: number, weekStart: string) {
  const week = database
    .prepare(
      "UPDATE plan_weeks SET state = 'submitted' WHERE user_id = ? AND start_day = ? RETURNING id, revision",
    )
    .get(userId, weekStart) as { id: number; revision: number };
  const question = database
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'approve_week', ?, 'Approve this week?', ?, 'open', '2026-01-03T12:00:00.000Z') RETURNING id",
    )
    .get(
      userId,
      String(week.id),
      JSON.stringify({ week_start: weekStart, revision: week.revision }),
    ) as { id: number };
  return { weekId: week.id, questionId: question.id };
}

const stateOf = (database: Database, weekId: number) =>
  database
    .prepare("SELECT state FROM plan_weeks WHERE id = ?")
    .pluck()
    .get(weekId);
const questionOf = (database: Database, id: number) =>
  database.prepare("SELECT status, answer FROM questions WHERE id = ?").get(id);

test("a plan_slot write returns a submitted week to draft and supersedes its question", async (context) => {
  const { admin, database, soup, revision } = await setup(context);
  const { weekId, questionId } = seedSubmitted(
    database,
    admin.user.id,
    "2026-01-04",
  );
  const planned = await call(admin, "POST", "/api/plan/slot", {
    position: 1,
    food_id: soup,
    day: "2026-01-07",
    week_revision: revision,
  });
  assert.equal(planned.status, 201);
  assert.equal(stateOf(database, weekId), "draft");
  assert.deepEqual(questionOf(database, questionId), {
    status: "answered",
    answer: null,
  });
  const late = await call(admin, "POST", "/api/questions/answer", {
    id: questionId,
    answer: { action: "approve", mutation_id: crypto.randomUUID() },
  });
  assert.deepEqual(
    [late.status, late.body],
    [409, { error: { code: "already_answered" } }],
  );
});
