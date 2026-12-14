import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { submitPlanWeek } from "../queries/plan-weeks/submit-plan-week.ts";
import { supersedeApproveWeekQuestions } from "../queries/plan-weeks/supersede-approve-week-questions.ts";
import { createQuestion } from "../questions/kinds.ts";
import { approveWeekAnswer } from "./approval.ts";
import { checkWeekAndOrders, checkWeekShape } from "./check.ts";
import {
  currentPlanSettings,
  defaultWeekStart,
  findWeek,
  personToday,
  readPlanLimits,
  weekEnd,
  type weekStates,
} from "./weeks.ts";

export const submitWeekOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  method: "POST",
  bodyLimit: 4096,
  name: "submit_week",
  path: "/api/plan/weeks/submit",
  description:
    'Submit a plan week for approval at its current revision. The week and its order intents are checked as check_week does, inside the same write. A passing week becomes submitted with the limits that check used, any change note is cleared, and one "Approve this week?" question is raised for the person (question_id); an open one for the week is replaced. A failing week changes nothing: the reply is the check_week body with submitted false, a 200 that is a refusal, so read submitted. Without week_start it submits next week when it exists, otherwise the week containing today. The revision does not advance. Errors: 404 not_found; 409 week_closed, week_already_submitted, week_already_approved, stale_revision, limits_unavailable.',
  input: zod.strictObject({
    week_start: zod.iso.date().optional(),
    revision: zod.number().int().min(1),
  }),
  output: zod.strictObject({
    ...checkWeekShape,
    submitted: zod.boolean(),
    question_id: zod.number().int().optional(),
  }),
  handler(input, context) {
    const person = operationPerson(context);
    const now = context.clock.now();
    const today = personToday(person, now);
    // Runs the target catch-up outside the write transaction, like plan_batch.
    readPlanLimits(
      context.database,
      person,
      now,
      context.config,
      currentPlanSettings(context.database, person.id, today),
    );
    const body = writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const start =
        input.week_start ?? defaultWeekStart(database, person.id, today);
      const week = start === null ? null : findWeek(database, person.id, start);
      if (!week) throw new OperationError(404, "not_found");
      if (weekEnd(week.start_day) < today)
        throw new OperationError(409, "week_closed");
      if (week.state === "submitted")
        throw new OperationError(409, "week_already_submitted");
      if (week.state === "approved")
        throw new OperationError(409, "week_already_approved");
      if (week.revision !== input.revision)
        throw new OperationError(409, "stale_revision");
      const result = checkWeekAndOrders(
        database,
        person,
        now,
        context.config,
        week,
      );
      const { protein_floor_g, kcal_ceiling } = result.limits;
      if (!(protein_floor_g > 0 && kcal_ceiling > 0))
        throw new OperationError(409, "limits_unavailable");
      const refused = {
        ...result,
        week_start: week.start_day,
        revision: week.revision,
        week_state: week.state as (typeof weekStates)[number],
        submitted: false,
      };
      if (!result.pass) return refused;
      const submitted = submitPlanWeek(
        database,
        { protein_floor_g, kcal_ceiling, now: now.toISOString() },
        { user_id: person.id, id: week.id, revision: week.revision },
      );
      if (submitted.length !== 1)
        throw new Error("Week submit returned no row");
      supersedeApproveWeekQuestions(
        database,
        { now: now.toISOString() },
        { user_id: person.id, subject_ref: String(week.id) },
      );
      if (!context.questionKinds) throw new Error("Question kinds missing");
      const question = createQuestion(
        database,
        {
          userId: person.id,
          kind: "approve_week",
          subjectRef: String(week.id),
          prompt: "Approve this week?",
          answerSchema: {
            ...zod.toJSONSchema(approveWeekAnswer, {
              target: "draft-7",
              io: "input",
            }),
            week_start: week.start_day,
            revision: week.revision,
          },
        },
        context.clock,
        context.questionKinds,
      );
      return {
        ...refused,
        week_state: "submitted" as const,
        submitted: true,
        question_id: question.id,
      };
    });
    return { status: 200, body };
  },
});
