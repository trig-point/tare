import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { personToday, weekdayNames, weekdayOf } from "../plan/weeks.ts";
import { listOpenFreezeQuestions } from "../queries/prep/list-open-freeze-questions.ts";
import { selectFreezeNoticeContainer } from "../queries/prep/select-freeze-notice-container.ts";
import { selectOpenFreezeQuestion } from "../queries/prep/select-open-freeze-question.ts";
import { supersedeFreezeQuestion } from "../queries/prep/supersede-freeze-question.ts";
import { selectPerson } from "../queries/select-person.ts";
import { createQuestion, type QuestionKind } from "../questions/kinds.ts";
import { freezeContainer, linkIsLive } from "./containers.ts";

export const freezeQuestionKind = "freeze_container";
const freezeAnswer = zod.strictObject({ action: zod.literal("frozen") });

/** The container if it is still an in-date fridge container with no live slot; otherwise null. */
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
  if (container.spoil_by !== null && container.spoil_by < today) return null;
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

/** If a container is no longer unplaced in the fridge or is past its spoil-by day, Frozen closes the notice as superseded. */
export function freezeQuestionKinds(clock: {
  now(): Date;
}): [string, QuestionKind][] {
  const kind: QuestionKind = {
    name: freezeQuestionKind,
    answer: freezeAnswer,
    personOnly: true,
    apply(scope, question) {
      const database = scopeDatabase(scope);
      const person =
        question.user_id === null
          ? null
          : selectPerson(database, { id: question.user_id });
      if (!person) throw new Error("Freeze notice has no owner");
      const now = clock.now();
      const container = unplacedFridge(
        database,
        person as Person,
        now,
        personToday(person as Person, now),
        Number(question.subject_ref),
      );
      if (!container) return { status: "superseded" };
      freezeContainer(scope, person.id, container.id, now.toISOString());
      return { status: "applied" };
    },
  };
  return [[kind.name, kind]];
}
