import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "./support/submit-week.ts";
import { answer, approveAnswer, weekRow } from "./support/week-approval.ts";

test("a passing submit raises one approve_week question that Approve answers", async (context) => {
  const { admin, database } = await passingWeek(context);
  const revision = await weekRevision(admin);
  const submitted = await submit(admin, revision, weekStart);
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.submitted, true);
  const week = database
    .prepare(
      "SELECT id, state, revision, submitted_revision, submitted_protein_floor_g, submitted_kcal_ceiling FROM plan_weeks WHERE start_day = ?",
    )
    .get(weekStart) as Record<string, number | string>;
  assert.deepEqual(
    [
      week.state,
      week.revision,
      week.submitted_revision,
      week.submitted_protein_floor_g,
      week.submitted_kcal_ceiling,
    ],
    ["submitted", revision, revision, 150, 2100],
  );
  const questions = database
    .prepare(
      "SELECT id, subject_ref, answer_schema, status FROM questions WHERE kind = 'approve_week'",
    )
    .all() as {
    id: number;
    subject_ref: string;
    answer_schema: string;
    status: string;
  }[];
  assert.equal(questions.length, 1);
  const [question] = questions as [(typeof questions)[number]];
  assert.deepEqual(
    [question.subject_ref, question.status, submitted.body.question_id],
    [String(week.id), "open", question.id],
  );
  assert.deepEqual(JSON.parse(question.answer_schema).revision, revision);
  const approved = await answer(admin, question.id, approveAnswer());
  assert.equal(approved.status, 200);
  assert.equal(weekRow(database, Number(week.id)).state, "approved");
  assert.equal(
    (await call(admin, "GET", `/api/plan/weeks/${weekStart}`)).body.week.state,
    "approved",
  );
});
