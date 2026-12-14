import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { weekdayNames, weekdayOf } from "../plan/weeks.ts";
import { listOpenFreezeQuestions } from "../queries/prep/list-open-freeze-questions.ts";
import { selectFreezeNoticeContainer } from "../queries/prep/select-freeze-notice-container.ts";
import { selectOpenFreezeQuestion } from "../queries/prep/select-open-freeze-question.ts";
import { supersedeFreezeQuestion } from "../queries/prep/supersede-freeze-question.ts";
import { createQuestion, type QuestionKind } from "../questions/kinds.ts";
import { freezeContainer, linkIsLive } from "./containers.ts";

export const freezeQuestionKind = "freeze_container";
const freezeAnswer = zod.strictObject({ action: zod.literal("frozen") });

/** The container if it is still a fridge container with no live slot; otherwise null. */
function unplacedFridge(
  database: Database,
  person: Person,
  now: Date,
  today: string,
  containerId: number,
) {
  const [container] = selectFreezeNoticeContainer(database, {
    user_id: person.id,
    id: containerId,
  });
  if (container?.state !== "fridge") return null;
  const placed =
    container.planned_item_id !== null &&
    linkIsLive(database, person, container.planned_item_id, today, now);
  return placed ? null : container;
}

/**
 * Closes the person's open notices whose container is no longer unplaced in the fridge, then
 * raises one notice for each unfit container without an open notice. Retries find the open notice.
 */
export function syncFreezeNotices(
  database: Database,
  person: Person,
  now: Date,
  today: string,
  unfit: readonly number[],
  questionKinds: ReadonlyMap<string, QuestionKind>,
): void {
  writeTransaction(database, (scope) => {
    const inner = scopeDatabase(scope);
    for (const open of listOpenFreezeQuestions(inner, { user_id: person.id }))
      if (!unplacedFridge(inner, person, now, today, Number(open.subject_ref)))
        supersedeFreezeQuestion(
          inner,
          { now: now.toISOString() },
          { user_id: person.id, id: open.id },
        );
    for (const containerId of unfit) {
      const container = unplacedFridge(inner, person, now, today, containerId);
      const subjectRef = String(containerId);
      if (
        !container ||
        container.spoil_by === null ||
        selectOpenFreezeQuestion(inner, {
          user_id: person.id,
          subject_ref: subjectRef,
        })
      )
        continue;
      const weekday = weekdayNames[weekdayOf(container.spoil_by)] as string;
      createQuestion(
        inner,
        {
          userId: person.id,
          kind: freezeQuestionKind,
          subjectRef,
          prompt: `Freeze ${container.recipe_name} ${container.number}? It spoils ${weekday[0]?.toUpperCase()}${weekday.slice(1)}.`,
        },
        { now: () => now },
        questionKinds,
      );
    }
  });
}

/** Frozen on a container that has left the fridge closes the notice as superseded. */
export function freezeQuestionKinds(clock: {
  now(): Date;
}): [string, QuestionKind][] {
  const kind: QuestionKind = {
    name: freezeQuestionKind,
    answer: freezeAnswer,
    apply(scope, question) {
      if (question.user_id === null)
        throw new Error("Freeze notice has no owner");
      const [container] = selectFreezeNoticeContainer(scopeDatabase(scope), {
        user_id: question.user_id,
        id: Number(question.subject_ref),
      });
      if (container?.state !== "fridge") return { status: "superseded" };
      freezeContainer(
        scope,
        question.user_id,
        container.id,
        clock.now().toISOString(),
      );
      return { status: "applied" };
    },
  };
  return [[kind.name, kind]];
}
