import assert from "node:assert/strict";
import { writeTransaction } from "../../src/db.ts";
import { createOrderQuestionKinds } from "../../src/inbound/questions.ts";
import { lunchQuestionForPerson } from "../../src/plan/lunch-question.ts";
import { selectPerson } from "../../src/queries/select-person.ts";
import { json } from "./pantry-fake.ts";
import { setup } from "./prep-batch.ts";

export const wednesday = "2026-01-07";
export const lunchWindow = { start: "10:00", end: "11:30" };
export const workPayer = {
  name: "Work",
  daily_cents: 2500,
  weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  windows: [lunchWindow],
  delivery: "work",
  channels: ["groceries", "lunch"],
};
export const tossUpDay = {
  budget_use: "toss_up",
  payer: "Work",
  window: lunchWindow,
  estimate_cents: 2000,
};

type Setup = Awaited<ReturnType<typeof setup>>;
type Person = Setup["admin"];

/** An approved week of 2026-01-04 whose Wednesday is a toss-up day with a 10:00 to 11:30 window. */
export async function lunchSetup(context: Parameters<typeof setup>[0]) {
  const users = await setup(context);
  const { admin, database } = users;
  let current = new Date("2026-01-03T12:00:00.000Z");
  const clock = { now: () => current };
  const at = (value: string) => {
    current = new Date(value);
    users.setNow(value);
  };
  const questionKinds = createOrderQuestionKinds({ clock });
  const saved = await json(admin, "/api/plan/settings", {
    payers: [workPayer],
  });
  assert.equal(saved.status, 200);
  const setDay = (person: Person, body: object, day = wednesday) =>
    json(person, "/api/plan/weeks/day", {
      day,
      revision: weekRevision(person),
      ...body,
    });
  const weekRevision = (person: Person) =>
    database
      .prepare("SELECT revision FROM plan_weeks WHERE user_id = ?")
      .pluck()
      .get(person.user.id) as number;
  const approve = (person: Person) =>
    database
      .prepare("UPDATE plan_weeks SET state = 'approved' WHERE user_id = ?")
      .run(person.user.id);
  assert.equal((await setDay(admin, tossUpDay)).status, 200);
  approve(admin);
  /** One per-person run in its own write transaction, as the job does. */
  const tick = (person: Person = admin) => {
    const owner = selectPerson(database, { id: person.user.id });
    assert.ok(owner);
    return writeTransaction(database, (scope) =>
      lunchQuestionForPerson(scope, owner, clock.now(), questionKinds),
    );
  };
  const questions = (person: Person = admin) =>
    database
      .prepare(
        "SELECT id, status, answer, subject_ref FROM questions WHERE user_id = ? AND kind = 'order_lunch_today' ORDER BY id",
      )
      .all(person.user.id) as {
      id: number;
      status: string;
      answer: string | null;
      subject_ref: string;
    }[];
  return {
    ...users,
    clock,
    questionKinds,
    at,
    tick,
    questions,
    setDay,
    approve,
    weekRevision,
  };
}
