import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { answerQuestion } from "../queries/answer-question.ts";
import { selectDay } from "../queries/select-day.ts";
import { selectOpenDayRequest } from "../queries/select-open-day-request.ts";
import { signOffDay } from "../queries/sign-off-day.ts";
import { createQuestion, type QuestionKind } from "../questions/kinds.ts";
import { readLedger } from "./ledger.ts";

const answer = zod.strictObject({ action: zod.enum(["sign_off", "not_yet"]) });
const asked = zod.object({
  entries: zod.array(zod.tuple([zod.number(), zod.string()])),
});

// What the owner was shown: an intake edit moves updated_at, a tag edit does not.
function readRequest(database: Database, userId: number, day: string) {
  const ledger = readLedger(database, userId, day);
  return {
    ...ledger,
    pairs: ledger.entries.map(({ id, updated_at }) => [id, updated_at]),
  };
}

function close(
  database: Database,
  userId: number,
  id: number,
  clock: OperationContext["clock"],
) {
  const closed = answerQuestion(
    database,
    { answer: null, answered_at: clock.now().toISOString() },
    { actor_id: userId, actor_is_admin_browser: 0, id },
  );
  if (closed.length !== 1) throw new Error("Could not close question");
}

export function closeDayRequest(
  database: Database,
  userId: number,
  day: string,
  clock: OperationContext["clock"],
) {
  const open = selectOpenDayRequest(database, { user_id: userId, day });
  if (open) close(database, userId, open.id, clock);
}

export function signOffDayKind(clock: OperationContext["clock"]): QuestionKind {
  return {
    name: "sign_off_day",
    personOnly: true,
    answer,
    apply(scope, question, input) {
      if (answer.parse(input).action === "not_yet")
        return { status: "applied" };
      const database = scopeDatabase(scope);
      const userId = question.user_id;
      if (userId === null) throw new Error("Day question has no owner");
      const day = question.subject_ref;
      const { entries } = asked.parse(JSON.parse(question.answer_schema));
      const { pairs } = readRequest(database, userId, day);
      if (JSON.stringify(pairs) !== JSON.stringify(entries))
        return { status: "superseded" };
      const signed = signOffDay(database, {
        user_id: userId,
        day,
        signed_off_at: clock.now().toISOString(),
        hunger: null,
        fullness: null,
        notes: null,
        set_hunger: 0,
        set_fullness: 0,
        set_notes: 0,
      });
      if (!signed) throw new Error("Day sign-off returned no row");
      return { status: "applied" };
    },
  };
}

export function askDaySignOff(day: string, context: OperationContext) {
  const { database, clock, questionKinds } = context;
  if (!questionKinds) throw new Error("Question kinds missing");
  const userId = operationPerson(context).id;
  return writeTransaction(database, () => {
    if (selectDay(database, { user_id: userId, day })?.signed_off_at)
      throw new OperationError(409, "day_signed_off");
    const { entries, totals, pairs } = readRequest(database, userId, day);
    if (entries.length === 0) throw new OperationError(409, "day_empty");
    if (entries.some(({ kcal }) => kcal === null))
      throw new OperationError(409, "day_incomplete");
    const open = selectOpenDayRequest(database, { user_id: userId, day });
    if (open) {
      const shown = asked.parse(JSON.parse(open.answer_schema)).entries;
      if (JSON.stringify(shown) === JSON.stringify(pairs))
        return { status: 200 as const, body: { id: open.id } };
      close(database, userId, open.id, clock);
    }
    const count =
      entries.length === 1 ? "1 entry" : `${entries.length} entries`;
    const question = createQuestion(
      database,
      {
        userId,
        kind: "sign_off_day",
        subjectRef: day,
        prompt: `Sign off ${day}? ${count}, ${Math.round(totals.kcal.known_subtotal)} kcal.`,
        answerSchema: {
          ...zod.toJSONSchema(answer, { target: "draft-7", io: "input" }),
          entries: pairs,
          details: entries.map(
            ({ name, kcal }) =>
              `${name ?? "Food"}: ${Math.round(kcal as number)} kcal`,
          ),
        },
      },
      clock,
      questionKinds,
    );
    return { status: 201 as const, body: { id: question.id } };
  });
}
