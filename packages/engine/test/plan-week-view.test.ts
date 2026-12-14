import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "./support/submit-week.ts";

const view = (person: Parameters<typeof call>[0], start?: string) =>
  call(person, "GET", `/api/plan/week-view${start ? `/${start}` : ""}`);

test("a failing Thursday returns its totals and reason, and a person with no week is told so", async (context) => {
  const { admin, member } = await passingWeek(context);
  const unfree = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-08",
    free: false,
    revision: await weekRevision(admin),
  });
  assert.equal(unfree.status, 200);
  const { status, body } = await view(admin);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.status, "open_week");
  const thursday = body.check.data.days.find(
    (day: { day: string }) => day.day === "2026-01-08",
  );
  assert.deepEqual(
    [thursday.status, thursday.totals, thursday.reasons],
    ["fail", { kcal: 0, protein_g: 0 }, ["protein_short", "empty_slot"]],
  );
  assert.equal(body.check.data.pass, false);
  assert.equal(body.approval.question, null);
  assert.equal((await view(member)).body.status, "no_open_week");
});

test("a submitted week returns its open approval question", async (context) => {
  const { admin } = await passingWeek(context);
  const submitted = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(submitted.body.submitted, true);
  const { body } = await view(admin, weekStart);
  assert.equal(body.approval.state, "submitted");
  assert.equal(body.approval.question.id, submitted.body.question_id);
});
