import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { answerQuestion } from "../queries/answer-question.ts";
import { listOpenQuestions } from "../queries/list-open-questions.ts";
import { selectQuestion } from "../queries/select-question.ts";
import { selectUser } from "../queries/select-user.ts";

import { askEntryNutrition } from "./entry-nutrition.ts";

function visibility(context: OperationContext) {
  const actorId = operationPerson(context).id;
  const browser = isPersonCredential(context);
  return {
    actor_id: actorId,
    actor_is_admin_browser: Number(
      browser &&
        Boolean(selectUser(context.database, { id: actorId })?.is_admin),
    ),
  };
}

const isPersonCredential = ({ credential }: OperationContext) =>
  credential === "session" || credential === "access";

const questionOutput = zod.strictObject({
  id: zod.number().int(),
  kind: zod.string(),
  subject_ref: zod.string(),
  prompt: zod.string(),
  answer_schema: zod.record(zod.string(), zod.unknown()),
  created_at: zod.string(),
});
const queueOperation = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent" as const,
  admin: false,
};

export const questionOperations = [
  defineOperation({
    ...queueOperation,
    name: "list_questions",
    method: "GET",
    path: "/api/questions",
    input: zod.strictObject({}),
    output: zod.strictObject({ questions: zod.array(questionOutput) }),
    handler(_input, context) {
      const questions = listOpenQuestions(
        context.database,
        visibility(context),
      );
      return {
        status: 200,
        body: {
          questions: questions.map((question) => ({
            ...question,
            answer_schema: JSON.parse(question.answer_schema),
          })),
        },
      };
    },
  }),
  defineOperation({
    ...queueOperation,
    name: "ask_entry_nutrition",
    description:
      "Ask the owner for missing label nutrition on an intake entry.",
    method: "POST",
    path: "/api/questions/entry-nutrition",
    bodyLimit: 8192,
    input: zod.strictObject({ entry_id: zod.number().int().positive() }),
    output: zod.strictObject({ id: zod.number().int() }),
    handler(input, context) {
      return askEntryNutrition(input.entry_id, context);
    },
  }),
  defineOperation({
    ...queueOperation,
    name: "answer_question",
    method: "POST",
    path: "/api/questions/answer",
    bodyLimit: 8192,
    input: zod.strictObject({
      id: zod.number().int().positive(),
      answer: zod.unknown(),
    }),
    output: zod.strictObject({
      id: zod.number().int(),
      status: zod.literal("answered"),
      weight_logged: zod.boolean().optional(),
      approval: zod
        .strictObject({
          id: zod.number().int(),
          revision: zod.number().int(),
          covered_intent_ids: zod.array(zod.number().int()),
        })
        .optional(),
    }),
    handler(input, context) {
      const { database, clock } = context;
      const result = writeTransaction(database, (scope) => {
        const actor = visibility(context);
        const question = selectQuestion(database, { ...actor, id: input.id });
        if (!question) throw new OperationError(404, "not_found");
        const kinds = context.questionKinds;
        const kind = kinds?.get(question.kind);
        if (question.status === "answered") {
          if (!kind?.replay) throw new OperationError(409, "already_answered");
          if (kind.personOnly && !isPersonCredential(context))
            throw new OperationError(403, "person_only");
          const replayed = kind.replay(scope, question, input.answer);
          if (!replayed) throw new OperationError(409, "already_answered");
          return { outcome: replayed, id: question.id };
        }
        if (!kind || !kinds)
          throw new OperationError(409, "kind_not_supported");
        if (kind.personOnly && !isPersonCredential(context))
          throw new OperationError(403, "person_only");
        const answer = kind.answer.safeParse(input.answer);
        if (!answer.success) throw new OperationError(400, "invalid_answer");
        const outcome = kind.apply(scope, question, answer.data, kinds);
        const closed = answerQuestion(
          database,
          {
            answer: JSON.stringify(answer.data),
            answered_at: clock.now().toISOString(),
          },
          { ...actor, id: question.id },
        );
        if (closed.length !== 1) throw new Error("Could not close question");
        return { outcome, id: question.id };
      });
      if (result.outcome.status === "superseded")
        throw new OperationError(409, "order_superseded");
      return {
        status: 200 as const,
        body: {
          id: result.id,
          status: "answered",
          ...(result.outcome.weight_logged === undefined
            ? {}
            : { weight_logged: result.outcome.weight_logged }),
          ...(result.outcome.approval === undefined
            ? {}
            : { approval: result.outcome.approval }),
        },
      };
    },
  }),
];
