import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { scopeDatabase } from "../db.ts";
import { listRecipeDraftAnswers } from "../queries/list-recipe-draft-answers.ts";
import { reviewRecipe } from "../queries/review-recipe.ts";
import type { SelectQuestionResult } from "../queries/select-question.ts";
import { selectRecipe } from "../queries/select-recipe.ts";
import { setRecipeState } from "../queries/set-recipe-state.ts";
import { supersedeRecipeQuestions as closeRecipeQuestions } from "../queries/supersede-recipe-questions.ts";
import { createQuestion, type QuestionKind } from "../questions/kinds.ts";

const draftAnswer = zod.discriminatedUnion("action", [
  zod.strictObject({ action: zod.literal("approve") }),
  zod.strictObject({
    action: zod.literal("change"),
    note: zod.string().trim().min(1).max(500),
  }),
]);
const joinedAnswer = zod.discriminatedUnion("action", [
  zod.strictObject({ action: zod.literal("keep") }),
  zod.strictObject({ action: zod.literal("drop") }),
]);
const questionExtras = zod.object({ revision: zod.number().int() });

export interface RecipeQuestionSnapshot {
  id: number;
  name: string;
  slot: string;
  containers: number;
  revision: number;
  inputs: { food_name: string | null; amount: string; note: string | null }[];
  nutrition: {
    per_container: {
      kcal: number | null;
      protein_g: number | null;
      carbs_g: number | null;
      fat_g: number | null;
    };
  } | null;
}

function ownedRecipe(database: Database, question: SelectQuestionResult) {
  if (question.user_id === null)
    throw new Error("Recipe question has no owner");
  const recipe = selectRecipe(database, {
    user_id: question.user_id,
    id: Number(question.subject_ref),
  });
  const { revision } = questionExtras.parse(JSON.parse(question.answer_schema));
  return { recipe, revision, userId: question.user_id };
}

/** Both kinds apply only to the revision they were raised for. */
export function recipeQuestionKinds(clock: {
  now(): Date;
}): [string, QuestionKind][] {
  const draft: QuestionKind = {
    name: "recipe_draft",
    answer: draftAnswer,
    personOnly: true,
    apply(scope, question, value) {
      const database = scopeDatabase(scope);
      const { recipe, revision, userId } = ownedRecipe(database, question);
      if (!recipe || recipe.state !== "draft" || recipe.revision !== revision)
        return { status: "superseded" };
      const answer = draftAnswer.parse(value);
      const [updated] = reviewRecipe(
        database,
        {
          state: answer.action === "approve" ? "approved" : "draft",
          change_note: answer.action === "change" ? answer.note : null,
          now: clock.now().toISOString(),
        },
        { user_id: userId, id: recipe.id, revision },
      );
      if (!updated) throw new Error("Recipe review returned no row");
      return { status: "applied" };
    },
  };
  const joined: QuestionKind = {
    name: "recipe_joined",
    answer: joinedAnswer,
    personOnly: true,
    apply(scope, question, value) {
      const database = scopeDatabase(scope);
      const { recipe, revision, userId } = ownedRecipe(database, question);
      if (
        !recipe ||
        recipe.state !== "approved" ||
        recipe.revision !== revision
      )
        return { status: "superseded" };
      if (joinedAnswer.parse(value).action === "drop") {
        const [updated] = setRecipeState(
          database,
          {
            state: "dropped",
            dropped_from: "approved",
            now: clock.now().toISOString(),
          },
          { user_id: userId, id: recipe.id, revision },
        );
        if (!updated) throw new Error("Recipe drop returned no row");
      }
      return { status: "applied" };
    },
  };
  return [
    [draft.name, draft],
    [joined.name, joined],
  ];
}

/**
 * True when the last `count` answered draft questions were each an Approve on
 * their recipe's first answered question. Superseded questions have no answer
 * and never appear; any Change in the window fails it until it scrolls out.
 */
export function graduates(
  database: Database,
  userId: number,
  count: number,
): boolean {
  const rows = listRecipeDraftAnswers(database, {
    user_id: userId,
    limit: count,
  });
  return (
    rows.length === count &&
    rows.every(
      (row) =>
        row.first_answered === 1 &&
        draftAnswer.parse(JSON.parse(row.answer as string)).action ===
          "approve",
    )
  );
}

export function supersedeRecipeQuestions(
  database: Database,
  userId: number,
  recipeId: number,
  now: Date,
) {
  closeRecipeQuestions(
    database,
    { now: now.toISOString() },
    { user_id: userId, subject_ref: String(recipeId) },
  );
}

function details(recipe: RecipeQuestionSnapshot) {
  const per = recipe.nutrition?.per_container;
  const parts = per
    ? [
        per.kcal === null ? null : `${Math.round(per.kcal)} kcal`,
        per.protein_g === null
          ? null
          : `${Math.round(per.protein_g)} g protein`,
        per.carbs_g === null ? null : `${Math.round(per.carbs_g)} g carbs`,
        per.fat_g === null ? null : `${Math.round(per.fat_g)} g fat`,
      ].filter((part) => part !== null)
    : [];
  return [
    `${recipe.slot}, ${recipe.containers} ${recipe.containers === 1 ? "container" : "containers"}`,
    ...recipe.inputs.map(
      (input) =>
        `${input.amount} ${input.food_name ?? "food"}${input.note ? ` (${input.note})` : ""}`,
    ),
    ...(parts.length > 0 ? [`Per container: ${parts.join(", ")}`] : []),
  ];
}

/** Replaces any open question for the recipe with one for its current revision. */
export function raiseRecipeQuestion(
  database: Database,
  userId: number,
  recipe: RecipeQuestionSnapshot,
  kind: "recipe_draft" | "recipe_joined",
  context: {
    clock: { now(): Date };
    questionKinds?: ReadonlyMap<string, QuestionKind>;
  },
) {
  if (!context.questionKinds) throw new Error("Question kinds missing");
  supersedeRecipeQuestions(database, userId, recipe.id, context.clock.now());
  const answer = kind === "recipe_draft" ? draftAnswer : joinedAnswer;
  return createQuestion(
    database,
    {
      userId,
      kind,
      subjectRef: String(recipe.id),
      prompt:
        kind === "recipe_draft"
          ? `Approve ${recipe.name}?`
          : `${recipe.name} joined your rotation. Keep it?`,
      answerSchema: {
        ...zod.toJSONSchema(answer, { target: "draft-7", io: "input" }),
        revision: recipe.revision,
        details: details(recipe),
      },
    },
    context.clock,
    context.questionKinds,
  );
}
