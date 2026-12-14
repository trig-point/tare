import { setImmediate } from "node:timers/promises";
import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { itemContainer, releaseContainer } from "../prep/containers.ts";
import { listPeople } from "../queries/home-assistant/list-people.ts";
import { listPlannedItems } from "../queries/list-planned-items.ts";
import { listOpenLunchQuestions } from "../queries/plan-lunch/list-open-lunch-questions.ts";
import { selectAnsweredLunchQuestion } from "../queries/plan-lunch/select-answered-lunch-question.ts";
import { selectOpenLunchQuestion } from "../queries/plan-lunch/select-open-lunch-question.ts";
import { supersedeLunchQuestions } from "../queries/plan-lunch/supersede-lunch-questions.ts";
import { insertOrderIntent } from "../queries/plan-orders/insert-order-intent.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { setPlanWeekDay } from "../queries/plan-weeks/set-plan-week-day.ts";
import { selectPerson } from "../queries/select-person.ts";
import { createQuestion, type QuestionKind } from "../questions/kinds.ts";
import { formatClock } from "./clock.ts";
import { assertPlacement, payerWithId } from "./orders.ts";
import { windowInstants } from "./order-window.ts";
import { type DayLunch, readPayers, type StoredPayer } from "./payers.ts";
import { selectedTemplate } from "./reader.ts";
import { findWeekByDay, personToday } from "./weeks.ts";

export const lunchQuestionKind = "order_lunch_today";
const lunchAnswer = zod.strictObject({ action: zod.enum(["yes", "no"]) });

type LunchPerson = Pick<Person, "id" | "timezone" | "day_start_hour">;
type DayRow = ReturnType<typeof listPlanWeekDays>[number];
interface Eligible {
  weekId: number;
  row: DayRow;
  lunch: DayLunch;
}
interface LunchQuestion {
  id: number;
  kind: string;
  subject_ref: string;
  prompt: string;
  answer_schema: string;
}

/** Today's toss-up lunch of an approved week, while its stored window is open. Stored data that no longer maps counts as not eligible. */
function eligibleLunch(
  database: Database,
  person: LunchPerson,
  day: string,
  now: Date,
): Eligible | null {
  if (day !== personToday(person as Person, now)) return null;
  const week = findWeekByDay(database, person.id, day);
  if (!week || week.state !== "approved") return null;
  const row = listPlanWeekDays(database, {
    user_id: person.id,
    week_id: week.id,
  }).find((candidate) => candidate.day === day);
  if (
    !row ||
    row.budget_use !== "toss_up" ||
    row.free === 1 ||
    row.lunch_payer_id === null ||
    row.lunch_start_minute === null ||
    row.lunch_end_minute === null ||
    row.lunch_estimate_cents === null
  )
    return null;
  const lunch = {
    payer_id: row.lunch_payer_id,
    start_minute: row.lunch_start_minute,
    end_minute: row.lunch_end_minute,
    estimate_cents: row.lunch_estimate_cents,
  };
  try {
    const window = windowInstants(
      person,
      day,
      lunch.start_minute,
      lunch.end_minute,
    );
    // assertPlacement checks only the end of the window, so the start is checked here.
    if (now < window.start || now >= window.end) return null;
  } catch (error) {
    if (error instanceof OperationError) return null;
    throw error;
  }
  return { weekId: week.id, row, lunch };
}

/** The payer when the day's estimate fits its rules and budget, else null. */
function fittingPayer(
  database: Database,
  person: LunchPerson,
  now: Date,
  day: string,
  lunch: DayLunch,
): StoredPayer | null {
  try {
    const payer = payerWithId(readPayers(database, person.id), lunch.payer_id);
    assertPlacement(database, person, now, {
      day,
      purpose: "lunch",
      payer,
      startMinute: lunch.start_minute,
      endMinute: lunch.end_minute,
      estimateCents: lunch.estimate_cents,
      exceptId: 0,
    });
    return payer;
  } catch (error) {
    if (error instanceof OperationError) return null;
    throw error;
  }
}

/**
 * Closes the person's open lunch questions that are no longer eligible, then raises today's
 * when it is eligible and fits. Callers hold the write transaction and pass one sampled instant.
 */
export function lunchQuestionForPerson(
  scope: WriteScope,
  person: LunchPerson,
  now: Date,
  questionKinds: ReadonlyMap<string, QuestionKind>,
): LunchQuestion | null {
  const database = scopeDatabase(scope);
  for (const open of listOpenLunchQuestions(database, { user_id: person.id }))
    if (!eligibleLunch(database, person, open.subject_ref, now))
      supersedeLunchQuestions(
        database,
        { now: now.toISOString() },
        { user_id: person.id, subject_ref: open.subject_ref },
      );
  const day = personToday(person as Person, now);
  const eligible = eligibleLunch(database, person, day, now);
  if (!eligible) return null;
  const payer = fittingPayer(database, person, now, day, eligible.lunch);
  if (!payer) return null;
  const key = { user_id: person.id, subject_ref: day };
  const existing = selectOpenLunchQuestion(database, key);
  if (existing) return existing;
  // A person's answer, even a rejected Yes, ends the day's question.
  if (selectAnsweredLunchQuestion(database, key)) return null;
  const { lunch } = eligible;
  return createQuestion(
    database,
    {
      userId: person.id,
      kind: lunchQuestionKind,
      subjectRef: day,
      prompt: "Order lunch today? It fits the plan.",
      answerSchema: {
        ...zod.toJSONSchema(lunchAnswer, { target: "draft-7", io: "input" }),
        day,
        window_start: formatClock(lunch.start_minute),
        window_end: formatClock(lunch.end_minute),
        estimate_cents: lunch.estimate_cents,
        payer: payer.name,
      },
    },
    { now: () => now },
    questionKinds,
  );
}

/** The lunch question's answers read the day again, so a plan changed since the question was raised is never trusted from its extras. */
export function lunchQuestionKinds(clock: {
  now(): Date;
}): [string, QuestionKind][] {
  const kind: QuestionKind = {
    name: lunchQuestionKind,
    answer: lunchAnswer,
    personOnly: true,
    apply(scope, question, value) {
      if (lunchAnswer.parse(value).action === "no")
        return { status: "applied" };
      const database = scopeDatabase(scope);
      const person =
        question.user_id === null
          ? null
          : selectPerson(database, { id: question.user_id });
      if (!person) throw new Error("Lunch question has no owner");
      const now = clock.now();
      const day = question.subject_ref;
      const eligible = eligibleLunch(database, person, day, now);
      if (
        !eligible ||
        !fittingPayer(database, person, now, day, eligible.lunch)
      )
        return { status: "superseded" };
      const { lunch, row } = eligible;
      const stamp = now.toISOString();
      const intent = insertOrderIntent(database, {
        user_id: person.id,
        week_id: eligible.weekId,
        day,
        purpose: "lunch",
        payer_id: lunch.payer_id,
        start_minute: lunch.start_minute,
        end_minute: lunch.end_minute,
        estimate_cents: lunch.estimate_cents,
        state: "approved",
        changed_after_approval: 1,
        created_at: stamp,
      });
      if (!intent) throw new Error("Lunch intent insert returned no row");
      const updated = setPlanWeekDay(
        database,
        {
          free: row.free,
          budget_use: "lunch",
          lunch_payer_id: row.lunch_payer_id,
          lunch_start_minute: row.lunch_start_minute,
          lunch_end_minute: row.lunch_end_minute,
          lunch_estimate_cents: row.lunch_estimate_cents,
        },
        { user_id: person.id, week_id: eligible.weekId, day },
      );
      if (updated.changes !== 1) throw new Error("Lunch day update failed");
      releaseLunchContainers(scope, person, day, now);
      return { status: "applied" };
    },
  };
  return [[kind.name, kind]];
}

/** Only a container-backed planned lunch is released; a pantry lunch stays planned. */
function releaseLunchContainers(
  scope: WriteScope,
  person: LunchPerson,
  day: string,
  now: Date,
) {
  const database = scopeDatabase(scope);
  const plan = selectedTemplate(database, person, day, now);
  if (!plan.template) return;
  const positions = new Set(
    plan.slots
      .filter((slot) => slot.name.trim().toLowerCase() === "lunch")
      .map((slot) => slot.position),
  );
  const items = listPlannedItems(database, {
    user_id: person.id,
    day,
    template_id: plan.template.id,
  });
  for (const item of items) {
    if (
      item.state !== "planned" ||
      item.position === null ||
      !positions.has(item.position)
    )
      continue;
    const container = itemContainer(scope, person.id, item.id);
    if (container)
      releaseContainer(scope, person.id, container.id, now.toISOString());
  }
}

export function createLunchQuestionJob({
  database,
  clock,
  questionKinds,
}: {
  database: Database;
  clock: { now(): Date };
  questionKinds: ReadonlyMap<string, QuestionKind>;
}) {
  return {
    name: "order-lunch-today",
    schedule: "* * * * *",
    async run({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      let failed = 0;
      for (const person of listPeople(database)) {
        await setImmediate(undefined, { signal });
        try {
          writeTransaction(database, (scope) =>
            lunchQuestionForPerson(scope, person, clock.now(), questionKinds),
          );
        } catch (error) {
          failed++;
          console.error(
            "lunch_question_failed",
            person.id,
            error instanceof Error ? error.name : "UnknownError",
          );
        }
      }
      if (failed) throw new Error("Lunch question job failed");
      return "lunch_questions_checked";
    },
  };
}
