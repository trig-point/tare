import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { WriteScope } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import type { WeekApproval } from "../plan/approval.ts";
import { insertQuestion } from "../queries/insert-question.ts";
import type { SelectQuestionResult } from "../queries/select-question.ts";

export type ApplyOutcome =
  | { status: "applied"; weight_logged?: boolean; approval?: WeekApproval }
  | { status: "superseded" };
export interface QuestionKind {
  name: string;
  answer: zod.ZodType;
  /** Only a signed-in person may answer; agent and service tokens get `person_only`. */
  personOnly?: true;
  apply(
    scope: WriteScope,
    question: SelectQuestionResult,
    answer: unknown,
    questionKinds: ReadonlyMap<string, QuestionKind>,
  ): ApplyOutcome;
  /** Opt in to replay an answered question: return the stored outcome when this answer repeats the first one, else null. */
  replay?(
    scope: WriteScope,
    question: SelectQuestionResult,
    answer: unknown,
  ): ApplyOutcome | null;
}

export function createQuestion(
  database: Database,
  input: {
    userId: number | null;
    kind: string;
    subjectRef: string;
    prompt: string;
    answerSchema?: Record<string, unknown>;
  },
  clock: { now(): Date },
  questionKinds: ReadonlyMap<string, QuestionKind>,
) {
  const kind = questionKinds.get(input.kind);
  if (!kind) throw new OperationError(409, "kind_not_supported");
  const question = insertQuestion(database, {
    user_id: input.userId,
    kind: input.kind,
    subject_ref: input.subjectRef,
    prompt: input.prompt,
    answer_schema: JSON.stringify(
      input.answerSchema ??
        zod.toJSONSchema(kind.answer, { target: "draft-7", io: "input" }),
    ),
    created_at: clock.now().toISOString(),
  });
  if (!question) throw new Error("Could not create question");
  return question;
}
