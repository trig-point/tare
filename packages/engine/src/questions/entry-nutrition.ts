import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  adHocBasis,
  canTagEatingOut,
  eatingOutValue,
  takesMenuNumbers,
} from "../logging/eating-out.ts";
import { resolveProvenance } from "../logging/provenance.ts";
import { validateNumbers } from "../logging/schemas.ts";
import { nutritionLabel } from "../meal-nutrition/index.ts";
import {
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { answerQuestion } from "../queries/answer-question.ts";
import {
  type SelectIntakeEntryResult,
  selectIntakeEntry,
} from "../queries/select-intake-entry.ts";
import { selectIntakeToppingChange } from "../queries/select-intake-topping-change.ts";
import { selectOpenEntryQuestion } from "../queries/select-open-entry-question.ts";
import { updateIntake } from "../queries/update-intake.ts";
import { createQuestion, type QuestionKind } from "./kinds.ts";

const subject = zod.tuple([zod.number().int(), zod.string(), zod.string()]);
const answerMode = zod.object({
  calorie_state: zod.enum(["missing", "zero", "positive"]).optional(),
});

function calorieState({ kcal }: SelectIntakeEntryResult) {
  return kcal === null ? "missing" : kcal === 0 ? "zero" : "positive";
}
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

      const { calorie_state } = answerMode.parse(
        JSON.parse(question.answer_schema),
      );
      const state = calorieState(entry);
      if (calorie_state !== state) return { status: "superseded" };
      const answer = nutritionLabel.parse(input);
      const { kcal } = entry;
      if (state === "positive" && answer.kcal === 0)
        throw new OperationError(400, "invalid_answer");
      const ratio = state === "positive" ? (kcal as number) / answer.kcal : 1;
      const menu = takesMenuNumbers(database, entry);
      const scaled = {
        kcal: kcal ?? answer.kcal,
        kcal_low: kcal === null ? null : entry.kcal_low,
        kcal_high: kcal === null ? null : entry.kcal_high,
        protein_g: entry.protein_g ?? answer.protein_g * ratio,
        carbs_g: entry.carbs_g ?? answer.carbs_g * ratio,
        fat_g: entry.fat_g ?? answer.fat_g * ratio,
        fiber_g:
          entry.fiber_g ??
          (answer.fiber_g === undefined ? null : answer.fiber_g * ratio),
      };
      // A restaurant's published numbers replace the posted ones, unscaled.
      const published = {
        kcal: answer.kcal,
        kcal_low: null,
        kcal_high: null,
        protein_g: answer.protein_g,
        carbs_g: answer.carbs_g,
        fat_g: answer.fat_g,
        fiber_g: answer.fiber_g ?? entry.fiber_g,
      };
      const updated = {
        ...entry,
        ...(menu ? published : scaled),
        updated_at: clock.now().toISOString(),
      };
      if (entry.servings === null) {
        updated.provenance = resolveProvenance(
          { provenance: "label", source: answer.source },
          null,
        );
        updated.source = answer.source;
        updated.kcal_basis = menu
          ? "menu"
          : adHocBasis(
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
    // Its missing macros stay unknown: scaling a full label to its calories would invent them.
    if (
      selectIntakeToppingChange(database, {
        user_id: userId,
        intake_id: entry.id,
      })
    )
      throw new OperationError(409, "entry_has_topping_changes", {}, [
        "This entry was logged with a topping changed, so its label values cannot be asked for.",
      ]);
    if (complete(entry)) throw new OperationError(409, "nutrition_complete");
    const subjectRef = entrySubject(entry);
    const existing = selectOpenEntryQuestion(database, {
      user_id: userId,
      subject_ref: subjectRef,
    });
    const state = calorieState(entry);
    if (existing) {
      const { calorie_state } = answerMode.parse(
        JSON.parse(existing.answer_schema),
      );
      if (calorie_state === state)
        return { status: 200 as const, body: { id: existing.id } };
      const closed = answerQuestion(
        database,
        { answer: null, answered_at: clock.now().toISOString() },
        { actor_id: userId, actor_is_admin_browser: 0, id: existing.id },
      );
      if (closed.length !== 1) throw new Error("Could not close question");
    }

    const question = createQuestion(
      database,
      {
        userId,
        kind: "entry_nutrition",
        subjectRef,
        prompt:
          state === "positive"
            ? `Enter whole-meal label values for ${entry.name} (${entry.day}).`
            : `Enter label values for the portion of ${entry.name} you ate (${entry.day}).`,
        answerSchema: {
          ...zod.toJSONSchema(nutritionLabel, {
            target: "draft-7",
            io: "input",
          }),
          calorie_state: state,
        },
      },
      clock,
      questionKinds,
    );
    return { status: 201 as const, body: { id: question.id } };
  });
}
