import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { scopeDatabase } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { listUnapprovedWeekIntents } from "../queries/plan-orders/list-unapproved-week-intents.ts";
import { approvePlanWeek } from "../queries/plan-weeks/approve-plan-week.ts";
import { insertWeekApproval } from "../queries/plan-weeks/insert-week-approval.ts";
import { insertWeekApprovalIntent } from "../queries/plan-weeks/insert-week-approval-intent.ts";
import { listWeekApprovalIntents } from "../queries/plan-weeks/list-week-approval-intents.ts";
import { requestPlanWeekChanges } from "../queries/plan-weeks/request-plan-week-changes.ts";
import { selectPlanWeekSubmitRecord } from "../queries/plan-weeks/select-plan-week-submit-record.ts";
import { selectWeekApprovalByMutation } from "../queries/plan-weeks/select-week-approval-by-mutation.ts";
import type { QuestionKind } from "../questions/kinds.ts";
import { approveIntent } from "./order-lifecycle.ts";

export const approveWeekAnswer = zod.discriminatedUnion("action", [
  zod.strictObject({
    action: zod.literal("approve"),
    mutation_id: zod.uuid().transform((value) => value.toLowerCase()),
  }),
  zod.strictObject({
    action: zod.literal("change"),
    note: zod.string().trim().min(1).max(500),
  }),
]);
const questionExtras = zod.object({ revision: zod.number().int() });

export interface WeekApproval {
  id: number;
  revision: number;
  covered_intent_ids: number[];
}

function receipt(
  database: Database,
  userId: number,
  mutationId: string,
  weekRef: string,
): WeekApproval | null {
  const approval = selectWeekApprovalByMutation(database, {
    user_id: userId,
    mutation_id: mutationId,
  })[0];
  // A receipt belongs to the question's own week, never to another week that reused the id.
  if (!approval || String(approval.week_id) !== weekRef) return null;
  return {
    id: approval.id,
    revision: approval.revision,
    covered_intent_ids: listWeekApprovalIntents(database, {
      user_id: userId,
      approval_id: approval.id,
    }).map((row) => row.intent_id),
  };
}

/** The week comes from the question's owner and subject, so a week that has ended still answers. */
export function weekQuestionKinds(clock: {
  now(): Date;
}): [string, QuestionKind][] {
  const approveWeek: QuestionKind = {
    name: "approve_week",
    answer: approveWeekAnswer,
    personOnly: true,
    apply(scope, question, value) {
      const database = scopeDatabase(scope);
      if (question.user_id === null)
        throw new Error("Approval question has no owner");
      const userId = question.user_id;
      const { revision } = questionExtras.parse(
        JSON.parse(question.answer_schema),
      );
      const week = selectPlanWeekSubmitRecord(database, {
        user_id: userId,
        id: Number(question.subject_ref),
      })[0];
      // Throwing rolls the answer back, so the question stays open.
      if (
        !week ||
        week.state !== "submitted" ||
        week.revision !== revision ||
        week.submitted_revision !== revision ||
        week.submitted_protein_floor_g === null ||
        week.submitted_kcal_ceiling === null
      )
        throw new OperationError(409, "stale_revision");
      const answer = approveWeekAnswer.parse(value);
      const key = { user_id: userId, id: week.id, revision };
      if (answer.action === "change") {
        if (
          requestPlanWeekChanges(database, { note: answer.note }, key)
            .length !== 1
        )
          throw new Error("Week change request returned no row");
        return { status: "applied" };
      }
      if (
        selectWeekApprovalByMutation(database, {
          user_id: userId,
          mutation_id: answer.mutation_id,
        }).length > 0
      )
        throw new OperationError(409, "mutation_conflict");
      const approval = insertWeekApproval(database, {
        user_id: userId,
        week_id: week.id,
        revision,
        protein_floor_g: week.submitted_protein_floor_g,
        kcal_ceiling: week.submitted_kcal_ceiling,
        mutation_id: answer.mutation_id,
        approved_at: clock.now().toISOString(),
      });
      if (!approval) throw new Error("Approval insert returned no row");
      for (const intent of listUnapprovedWeekIntents(database, {
        user_id: userId,
        week_id: week.id,
      })) {
        approveIntent(database, intent, clock.now().toISOString());
        insertWeekApprovalIntent(database, {
          user_id: userId,
          approval_id: approval.id,
          intent_id: intent.id,
        });
      }
      if (approvePlanWeek(database, key).length !== 1)
        throw new Error("Week approval returned no row");
      const stored = receipt(
        database,
        userId,
        answer.mutation_id,
        String(week.id),
      );
      if (!stored) throw new Error("Approval receipt is missing");
      return { status: "applied", approval: stored };
    },
    replay(scope, question, value) {
      const parsed = approveWeekAnswer.safeParse(value);
      if (
        !parsed.success ||
        parsed.data.action !== "approve" ||
        question.user_id === null ||
        question.answer === null
      )
        return null;
      const stored = approveWeekAnswer.safeParse(JSON.parse(question.answer));
      if (
        !stored.success ||
        stored.data.action !== "approve" ||
        stored.data.mutation_id !== parsed.data.mutation_id
      )
        return null;
      const approval = receipt(
        scopeDatabase(scope),
        question.user_id,
        parsed.data.mutation_id,
        question.subject_ref,
      );
      return approval ? { status: "applied", approval } : null;
    },
  };
  return [[approveWeek.name, approveWeek]];
}
