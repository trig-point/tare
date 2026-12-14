import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import type { twoUsers } from "./two-users.ts";

type Person = Awaited<ReturnType<typeof twoUsers>>["admin"];

/** Seeds a submitted week and its open approval question by SQL, as `submit_week` will. */
export function seedSubmitted(
  database: Database,
  userId: number,
  weekStart: string,
  limits: { protein: number; kcal: number } | null = {
    protein: 120.5,
    kcal: 2000,
  },
) {
  const week = database
    .prepare(
      "UPDATE plan_weeks SET state = 'submitted' WHERE user_id = ? AND start_day = ? RETURNING id, revision",
    )
    .get(userId, weekStart) as { id: number; revision: number };
  if (limits)
    database
      .prepare(
        "UPDATE plan_weeks SET submitted_revision = ?, submitted_protein_floor_g = ?, submitted_kcal_ceiling = ?, submitted_at = '2026-01-03T12:00:00.000Z' WHERE id = ?",
      )
      .run(week.revision, limits.protein, limits.kcal, week.id);
  const question = database
    .prepare(
      "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, 'approve_week', ?, 'Approve this week?', ?, 'open', '2026-01-03T12:00:00.000Z') RETURNING id",
    )
    .get(
      userId,
      String(week.id),
      JSON.stringify({ week_start: weekStart, revision: week.revision }),
    ) as { id: number };
  return {
    weekId: week.id,
    questionId: question.id,
    revision: week.revision,
  };
}

export const weekRow = (database: Database, weekId: number) =>
  database
    .prepare("SELECT state, change_note, revision FROM plan_weeks WHERE id = ?")
    .get(weekId) as {
    state: string;
    change_note: string | null;
    revision: number;
  };

export const questionRow = (database: Database, id: number) =>
  database
    .prepare("SELECT status, answer FROM questions WHERE id = ?")
    .get(id) as { status: string; answer: string | null };

export const answer = (person: Person, id: number, value: unknown) =>
  person.request("/api/questions/answer", {
    method: "POST",
    body: JSON.stringify({ id, answer: value }),
  });

export const approveAnswer = (mutation_id: string = crypto.randomUUID()) => ({
  action: "approve",
  mutation_id,
});

/** After a write the week is draft, its question is superseded, and a late Approve is refused. */
export async function assertReturnedToDraft(
  database: Database,
  person: Person,
  seeded: { weekId: number; questionId: number },
) {
  assert.equal(weekRow(database, seeded.weekId).state, "draft");
  assert.deepEqual(questionRow(database, seeded.questionId), {
    status: "answered",
    answer: null,
  });
  const late = await answer(person, seeded.questionId, approveAnswer());
  assert.deepEqual(
    [late.status, await late.json()],
    [409, { error: { code: "already_answered" } }],
  );
}
