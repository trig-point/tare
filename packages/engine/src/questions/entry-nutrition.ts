import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  adHocBasis,
  canTagEatingOut,
  eatingOutValue,
} from "../logging/eating-out.ts";
import { resolveProvenance } from "../logging/provenance.ts";
import { validateNumbers } from "../logging/schemas.ts";
import { nutritionLabel } from "../meal-nutrition/index.ts";
import {
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import {
  type SelectIntakeEntryResult,
  selectIntakeEntry,
} from "../queries/select-intake-entry.ts";
import { selectOpenEntryQuestion } from "../queries/select-open-entry-question.ts";
import { updateIntake } from "../queries/update-intake.ts";
import { createQuestion, type QuestionKind } from "./kinds.ts";

const subject = zod.tuple([zod.number().int(), zod.string(), zod.string()]);
const answerMode = zod.object({ whole_meal: zod.boolean() });
const entrySubject = (entry: SelectIntakeEntryResult) =>
  JSON.stringify([entry.id, entry.client_id, entry.created_at]);

const complete = ({
  kcal,
  protein_g,
  carbs_g,
  fat_g,
}: SelectIntakeEntryResult) =>
  kcal !== null && protein_g !== null && carbs_g !== null && fat_g !== null;

export function entryNutritionKind(
  clock: OperationContext["clock"],
): QuestionKind {
  return {
    name: "entry_nutrition",
    answer: nutritionLabel,
    apply(scope, question, input) {
      const database = scopeDatabase(scope);
      const [id] = subject.parse(JSON.parse(question.subject_ref));
      if (question.user_id === null)
        throw new Error("Entry question has no owner");
      const owner = { id, user_id: question.user_id };
      const entry = selectIntakeEntry(database, owner);
      if (!entry || entrySubject(entry) !== question.subject_ref)
        return { status: "superseded" };
      if (complete(entry)) return { status: "applied" };

      const { whole_meal } = answerMode.parse(
        JSON.parse(question.answer_schema),
      );
      const answer = nutritionLabel.parse(input);
      const { kcal } = entry;
      const needsScale = kcal !== null && kcal > 0;
      if (whole_meal !== needsScale) return { status: "superseded" };
      if (needsScale && answer.kcal === 0)
        throw new OperationError(400, "invalid_answer");
      const ratio = needsScale ? kcal / answer.kcal : 1;
      const updated = {
        ...entry,
        kcal: kcal ?? answer.kcal,
        kcal_low: kcal === null ? null : entry.kcal_low,
        kcal_high: kcal === null ? null : entry.kcal_high,
        protein_g: entry.protein_g ?? answer.protein_g * ratio,
        carbs_g: entry.carbs_g ?? answer.carbs_g * ratio,
        fat_g: entry.fat_g ?? answer.fat_g * ratio,
        fiber_g:
          entry.fiber_g ??
          (answer.fiber_g === undefined ? null : answer.fiber_g * ratio),
        updated_at: clock.now().toISOString(),
      };
      if (entry.food_id === null && entry.source_food_id === null) {
        updated.provenance = resolveProvenance(
          { provenance: "label", source: answer.source },
          null,
        );
        updated.source = answer.source;
        updated.kcal_basis = adHocBasis(
          undefined,
          updated.kcal,
          true,
          entry.packaged_food === 1,
        );
        updated.eating_out = eatingOutValue(
          undefined,
          entry.eating_out === 1,
          canTagEatingOut(database, updated),
        );
      }
      validateNumbers(updated);
      if (updateIntake(database, updated, owner).length !== 1)
        throw new Error("Intake update returned no entry");
      return { status: "applied" };
    },
  };
}

export function askEntryNutrition(entryId: number, context: OperationContext) {
  const { database, clock, questionKinds } = context;
  if (!questionKinds) throw new Error("Question kinds missing");
  const userId = operationPerson(context).id;
  return writeTransaction(database, () => {
    const entry = selectIntakeEntry(database, { user_id: userId, id: entryId });
    if (!entry) throw new OperationError(404, "not_found");
    if (complete(entry)) throw new OperationError(409, "nutrition_complete");
    const subjectRef = entrySubject(entry);
    const existing = selectOpenEntryQuestion(database, {
      user_id: userId,
      subject_ref: subjectRef,
    });
    if (existing) return { status: 200 as const, body: existing };

    const wholeMeal = entry.kcal !== null && entry.kcal > 0;
    const question = createQuestion(
      database,
      {
        userId,
        kind: "entry_nutrition",
        subjectRef,
        prompt: wholeMeal
          ? `Enter whole-meal label values for ${entry.name} (${entry.day}).`
          : `Enter label values for the portion of ${entry.name} you ate (${entry.day}).`,
        answerSchema: {
          ...zod.toJSONSchema(nutritionLabel, {
            target: "draft-7",
            io: "input",
          }),
          whole_meal: wholeMeal,
        },
      },
      clock,
      questionKinds,
    );
    return { status: 201 as const, body: { id: question.id } };
  });
}
