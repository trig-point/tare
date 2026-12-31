import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { foodPartError } from "../logging/intake.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { storedPlanSettings } from "../plan/weeks.ts";
import { deleteRecipeInputs } from "../queries/delete-recipe-inputs.ts";
import { insertRecipe } from "../queries/insert-recipe.ts";
import { insertRecipeInput } from "../queries/insert-recipe-input.ts";
import { listRecipeInputs } from "../queries/list-recipe-inputs.ts";
import { listRecipes } from "../queries/list-recipes.ts";
import { selectRecipe } from "../queries/select-recipe.ts";
import { selectRestorableRecipeJoined } from "../queries/select-restorable-recipe-joined.ts";
import { setRecipeMethod } from "../queries/set-recipe-method.ts";
import { setRecipeState } from "../queries/set-recipe-state.ts";
import { updateRecipe } from "../queries/update-recipe.ts";
import { quantityText, servingsText } from "./amount-text.ts";
import { findInput, findQuery, findRecipes, leftOutView } from "./find.ts";
import { methodColumns, methodInput, methodOf, methodView } from "./method.ts";
import { readInputs, recipeNutrition } from "./nutrition.ts";
import {
  graduates,
  moveRecipeQuestion,
  raiseRecipeQuestion,
  supersedeRecipeQuestions,
} from "./questions.ts";

const text = zod.string().trim().min(1);
const identifier = zod.number().int().positive();
const amount = zod.number().positive().max(100_000);
const inputRow = zod
  .strictObject({
    food_id: identifier.optional(),
    source_food_id: identifier.optional(),
    grams: amount.optional(),
    servings: amount.optional(),
    note: text.max(80).optional(),
  })
  .refine(
    (row) =>
      (row.food_id === undefined) !== (row.source_food_id === undefined) &&
      (row.grams === undefined) !== (row.servings === undefined),
  );
const saveInput = zod
  .strictObject({
    id: identifier.optional(),
    revision: identifier.optional(),
    name: text.max(120),
    slot: text.max(60),
    containers: zod.number().int().min(1).max(12),
    grocy_recipe_id: identifier.nullable().optional(),
    inputs: zod.array(inputRow).min(1).max(40),
    ...methodInput,
  })
  .refine(
    (input) => (input.id === undefined) === (input.revision === undefined),
  );
const stateInput = zod.strictObject({ id: identifier, revision: identifier });
const setMethodInput = stateInput.extend(methodInput);

const nutrientView = zod.strictObject({
  kcal: zod.number().nullable(),
  protein_g: zod.number().nullable(),
  carbs_g: zod.number().nullable(),
  fat_g: zod.number().nullable(),
  fiber_g: zod.number().nullable(),
});
const recipeView = zod.strictObject({
  id: identifier,
  name: zod.string(),
  slot: zod.string(),
  containers: identifier,
  state: zod.enum(["draft", "approved", "dropped"]),
  revision: identifier,
  change_note: zod.string().nullable(),
  grocy_recipe_id: identifier.nullable(),
  ...methodView,
  inputs: zod.array(
    zod.strictObject({
      food_id: identifier.nullable(),
      source_food_id: identifier.nullable(),
      food_name: zod.string().nullable(),
      grams: zod.number().nullable(),
      servings: zod.number().nullable(),
      amount: zod.string(),
      note: zod.string().nullable(),
    }),
  ),
  nutrition: zod
    .strictObject({
      total: nutrientView,
      per_container: nutrientView,
      provenance: zod.enum(["label", "estimated"]),
    })
    .nullable(),
  nutrition_issue: zod
    .strictObject({ code: zod.string(), part: identifier.nullable() })
    .nullable(),
});

type RecipeRow = NonNullable<ReturnType<typeof selectRecipe>>;
type InputRow = ReturnType<typeof listRecipeInputs>[number];
function view(
  database: Database,
  person: Person,
  recipe: RecipeRow,
  inputs: readonly InputRow[],
) {
  const values = inputs.map((input) => ({
    ...(input.food_id === null
      ? { source_food_id: input.source_food_id as number }
      : { food_id: input.food_id }),
    ...(input.grams === null
      ? { servings: input.servings as number }
      : { grams: input.grams }),
  }));
  const reads = readInputs(database, person, values);
  let nutrition = null;
  let issue = null;
  try {
    nutrition = recipeNutrition(reads, recipe.containers);
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    issue = { code: error.code, part: error.part ?? null };
  }
  return {
    id: recipe.id,
    name: recipe.name,
    slot: recipe.slot,
    containers: recipe.containers,
    state: recipe.state as "draft" | "approved" | "dropped",
    revision: recipe.revision,
    change_note: recipe.change_note,
    grocy_recipe_id: recipe.grocy_recipe_id,
    ...methodOf(recipe),
    inputs: inputs.map((input, index) => {
      const read = reads[index];
      return {
        food_id: input.food_id,
        source_food_id: input.source_food_id,
        food_name: read?.food?.name ?? null,
        grams: input.grams,
        servings: input.servings,
        amount:
          input.grams !== null
            ? `${quantityText(input.grams)} g`
            : read?.basis
              ? servingsText(input.servings as number, read.basis)
              : `${quantityText(input.servings as number)} servings`,
        note: input.note,
      };
    }),
    nutrition,
    nutrition_issue: issue,
  };
}

function owned(database: Database, person: Person, id: number) {
  const recipe = selectRecipe(database, { user_id: person.id, id });
  if (!recipe) throw new OperationError(404, "recipe_not_found");
  return recipe;
}

function withRevision(recipe: RecipeRow, revision: number) {
  if (recipe.revision !== revision)
    throw new OperationError(409, "stale_revision");
}

function uniqueName<Result>(callback: () => Result): Result {
  try {
    return callback();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "SQLITE_CONSTRAINT_UNIQUE"
    )
      throw new OperationError(409, "recipe_name_taken");
    throw error;
  }
}

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;
const output = zod.strictObject({ recipe: recipeView });

function stepRejection(error: zod.ZodError) {
  const issue = error.issues.find(
    ({ path, message }) =>
      path[0] === "steps" &&
      typeof path[1] === "number" &&
      message === "invalid_step",
  );
  return issue && typeof issue.path[1] === "number"
    ? new OperationError(400, "invalid_step", {}, undefined, issue.path[1] + 1)
    : undefined;
}

function changeState(
  name: "drop_recipe" | "restore_recipe",
  path: string,
  description: string,
) {
  return defineOperation({
    ...shared,
    name,
    description,
    method: "POST",
    path,
    bodyLimit: 1024,
    input: stateInput,
    output,
    handler({ id, revision }, context) {
      const person = operationPerson(context);
      return writeTransaction(context.database, (scope) => {
        const database = scopeDatabase(scope);
        const recipe = owned(database, person, id);
        withRevision(recipe, revision);
        const dropping = name === "drop_recipe";
        if (dropping === (recipe.state === "dropped"))
          throw new OperationError(
            409,
            dropping ? "recipe_dropped" : "recipe_not_dropped",
          );
        const [updated] = setRecipeState(
          database,
          {
            state: dropping ? "dropped" : (recipe.dropped_from as string),
            dropped_from: dropping ? recipe.state : null,
            now: context.clock.now().toISOString(),
          },
          { user_id: person.id, id, revision },
        );
        if (!updated) throw new Error("Recipe state update returned no row");
        const inputs = listRecipeInputs(database, { user_id: person.id });
        const shown = view(
          database,
          person,
          updated,
          inputs.filter((input) => input.recipe_id === id),
        );
        if (dropping)
          supersedeRecipeQuestions(
            database,
            person.id,
            id,
            context.clock.now(),
          );
        else if (updated.state === "draft")
          raiseRecipeQuestion(
            database,
            person.id,
            shown,
            "recipe_draft",
            context,
          );
        // Unless the person kept it, they decide again after a restore.
        else if (
          updated.state === "approved" &&
          selectRestorableRecipeJoined(database, {
            user_id: person.id,
            subject_ref: String(id),
          })
        )
          raiseRecipeQuestion(
            database,
            person.id,
            shown,
            "recipe_joined",
            context,
          );
        return { status: 200, body: { recipe: shown } };
      });
    },
  });
}

export const recipeOperations = [
  defineOperation({
    ...shared,
    name: "save_recipe",
    description:
      "Save a rotation recipe written as raw or dry inputs, never cooked weights. Send name, slot (the day-plan slot name it fills), containers (1 to 12) and 1 to 40 inputs. Each input has exactly one of food_id or source_food_id, exactly one of grams (the food needs a weight-based serving) or servings (of the food's own serving, so 4 servings of a 1/4 cup dry label is 1 cup dry), and an optional note up to 80 characters. Foods need known kcal and protein. Omit id and revision to create a draft; send both to replace a recipe, which returns it to draft. A stale revision is rejected. Nutrition is computed from the labels. Each save raises a question for the person, who approves it or answers with a change note; read change_note from list_recipes and save a new revision. After enough drafts approved unchanged, a new recipe joins approved with a Keep or Drop notice. Optional source_url (https), source_name, source_changes and steps (1 to 30, in order) say how to cook it. Mark every ingredient amount in braces, such as {1 1/2 cups} or {2}, and never mark a time or temperature. Write steps in your own words from the linked source, never from memory, never copy a page's text or photos, and say in source_changes what differs. A replace keeps the stored value of any of these four left out, and null clears it. To change only the steps or source of a saved recipe, use set_recipe_method, which keeps its state.",
    method: "POST",
    path: "/api/recipes",
    bodyLimit: 65_536,
    input: saveInput,
    mcpInput: zod.looseObject({
      id: zod.unknown().optional(),
      revision: zod.unknown().optional(),
      name: zod.unknown().optional(),
      slot: zod.unknown().optional(),
      containers: zod.unknown().optional(),
      grocy_recipe_id: zod.unknown().optional(),
      inputs: zod.union([zod.array(zod.unknown()), zod.unknown()]).optional(),
      source_url: zod.unknown().optional(),
      source_name: zod.unknown().optional(),
      source_changes: zod.unknown().optional(),
      steps: zod.union([zod.array(zod.unknown()), zod.unknown()]).optional(),
    }),
    inputRejection(error) {
      const stepError = stepRejection(error);
      if (stepError) return stepError;
      const index = error.issues.find(
        ({ path }) => path[0] === "inputs" && typeof path[1] === "number",
      )?.path[1];
      return typeof index === "number"
        ? foodPartError("invalid_part", index + 1)
        : undefined;
    },
    output,
    handler(input, context) {
      const person = operationPerson(context);
      return writeTransaction(context.database, (scope) => {
        const database = scopeDatabase(scope);
        const now = context.clock.now().toISOString();
        const existing =
          input.id === undefined ? null : owned(database, person, input.id);
        // A revision never graduates; only a new recipe can join approved.
        const joins =
          !existing &&
          graduates(
            database,
            person.id,
            storedPlanSettings(database, person.id).graduation_count,
          );
        const fields = {
          name: input.name,
          slot: input.slot,
          containers: input.containers,
          grocy_recipe_id:
            input.grocy_recipe_id === undefined
              ? (existing?.grocy_recipe_id ?? null)
              : input.grocy_recipe_id,
          ...methodColumns(existing, input),
          now,
        };
        if (existing) {
          withRevision(existing, input.revision as number);
          if (existing.state === "dropped")
            throw new OperationError(409, "recipe_dropped");
        }
        recipeNutrition(
          readInputs(database, person, input.inputs),
          input.containers,
        );
        const [saved] = uniqueName(() =>
          existing
            ? updateRecipe(database, fields, {
                user_id: person.id,
                id: existing.id,
                revision: existing.revision,
              })
            : [
                insertRecipe(database, {
                  ...fields,
                  user_id: person.id,
                  state: joins ? "approved" : "draft",
                }),
              ],
        );
        if (!saved) throw new Error("Recipe save returned no row");
        deleteRecipeInputs(database, {
          user_id: person.id,
          recipe_id: saved.id,
        });
        for (const [position, row] of input.inputs.entries())
          insertRecipeInput(database, {
            user_id: person.id,
            recipe_id: saved.id,
            position,
            food_id: row.food_id ?? null,
            source_food_id: row.source_food_id ?? null,
            grams: row.grams ?? null,
            servings: row.servings ?? null,
            note: row.note ?? null,
          });
        const inputs = listRecipeInputs(database, { user_id: person.id });
        const shown = view(
          database,
          person,
          saved,
          inputs.filter((row) => row.recipe_id === saved.id),
        );
        raiseRecipeQuestion(
          database,
          person.id,
          shown,
          joins ? "recipe_joined" : "recipe_draft",
          context,
        );
        return { status: existing ? 200 : 201, body: { recipe: shown } };
      });
    },
  }),
  defineOperation({
    ...shared,
    name: "list_recipes",
    description:
      'List the rotation recipes with their inputs in household measures, per-container nutrition computed from the inputs\' labels, state and revision. With no argument, every recipe is returned, dropped ones included. Any argument makes it a search, which leaves dropped recipes out and keeps drafts and approved ones; check state. All filters must hold. text matches the recipe name or an ingredient name, any case. slot is the whole slot name, any case. kcal_min, kcal_max and protein_min (grams) are per container. exclude is 1 to 20 foods, and commas separate foods, so "Lentils, raw" leaves out anything with "lentils" or "raw"; a recipe with an ingredient name containing one is left out, so a short word also matches longer ones. It matches ingredient names only and is not an allergy check. sort is name (the default) or protein_per_kcal, highest first. A search also returns left_out: unknown_nutrition counts recipes a calorie or protein filter could not judge, and unknown_ingredient those with an unnamed ingredient that exclude could not clear.',
    method: "GET",
    path: "/api/recipes",
    input: zod.strictObject(findInput),
    fromQuery: findQuery,
    output: zod.strictObject({
      recipes: zod.array(recipeView),
      left_out: leftOutView.optional(),
    }),
    handler(filters, context) {
      const person = operationPerson(context);
      const recipes = listRecipes(context.database, { user_id: person.id });
      const inputs = listRecipeInputs(context.database, { user_id: person.id });
      const shown = recipes.map((recipe) =>
        view(
          context.database,
          person,
          recipe,
          inputs.filter((input) => input.recipe_id === recipe.id),
        ),
      );
      return {
        status: 200,
        body:
          Object.keys(filters).length === 0
            ? { recipes: shown }
            : findRecipes(shown, filters),
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "set_recipe_method",
    description:
      "Set how a saved recipe is cooked without changing its state, ingredients or nutrition, so an approved recipe stays approved. Send id and the current revision; a field left out keeps its stored value and null clears it. The revision advances. A draft with a change_note is refused with recipe_change_requested: answer the note with save_recipe, which takes the same fields. Optional source_url (https), source_name, source_changes and steps (1 to 30, in order) say how to cook it. Mark every ingredient amount in braces, such as {1 1/2 cups} or {2}, and never mark a time or temperature. Write steps in your own words from the linked source, never from memory, never copy a page's text or photos, and say in source_changes what differs.",
    method: "POST",
    path: "/api/recipes/method",
    bodyLimit: 65_536,
    input: setMethodInput,
    mcpInput: zod.looseObject({
      id: zod.unknown().optional(),
      revision: zod.unknown().optional(),
      source_url: zod.unknown().optional(),
      source_name: zod.unknown().optional(),
      source_changes: zod.unknown().optional(),
      steps: zod.unknown().optional(),
    }),
    inputRejection: stepRejection,
    output,
    handler(input, context) {
      const person = operationPerson(context);
      return writeTransaction(context.database, (scope) => {
        const database = scopeDatabase(scope);
        const recipe = owned(database, person, input.id);
        withRevision(recipe, input.revision);
        if (recipe.state === "dropped")
          throw new OperationError(409, "recipe_dropped");
        // A Change answer closed the question, so only a save asks the person again.
        if (recipe.state === "draft" && recipe.change_note !== null)
          throw new OperationError(409, "recipe_change_requested");
        const [updated] = setRecipeMethod(
          database,
          {
            ...methodColumns(recipe, input),
            now: context.clock.now().toISOString(),
          },
          { user_id: person.id, id: recipe.id, revision: recipe.revision },
        );
        if (!updated) throw new Error("Recipe method update returned no row");
        moveRecipeQuestion(database, person.id, updated);
        const inputs = listRecipeInputs(database, { user_id: person.id });
        const shown = view(
          database,
          person,
          updated,
          inputs.filter((row) => row.recipe_id === updated.id),
        );
        return { status: 200, body: { recipe: shown } };
      });
    },
  }),
  changeState(
    "drop_recipe",
    "/api/recipes/drop",
    "Drop a recipe so it leaves future batches; existing batches are unchanged. Send id and the current revision.",
  ),
  changeState(
    "restore_recipe",
    "/api/recipes/restore",
    "Restore a dropped recipe to the state it had when dropped. Send id and the current revision.",
  ),
];
