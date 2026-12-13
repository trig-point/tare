import { createHash } from "node:crypto";
import { scaleBatch } from "@tare/nutrition";
import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { insertOwnedFood, type OwnedFoodValues } from "../foods/create.ts";
import { foodPartError, gramsToServings } from "../logging/intake.ts";
import { numbersFrom } from "../logging/schemas.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import {
  advanceWeekRevision,
  currentPlanSettings,
  defaultWeekStart,
  findWeek,
  personToday,
  readPlanLimits,
  weekEnd,
} from "../plan/weeks.ts";
import { listRecipeInputs } from "../queries/list-recipe-inputs.ts";
import { insertPrepBatch } from "../queries/prep/insert-prep-batch.ts";
import { insertPrepBatchInput } from "../queries/prep/insert-prep-batch-input.ts";
import { insertPrepContainer } from "../queries/prep/insert-prep-container.ts";
import { listPrepBatchInputs } from "../queries/prep/list-prep-batch-inputs.ts";
import { listPrepContainerIds } from "../queries/prep/list-prep-container-ids.ts";
import { selectPrepBatchByMutation } from "../queries/prep/select-prep-batch-by-mutation.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectRecipe } from "../queries/select-recipe.ts";
import { selectTemplateSlots } from "../queries/select-template-slots.ts";
import { quantityText, servingsText } from "../recipes/amount-text.ts";
import {
  type RecipeInputRead,
  type RecipeInputValue,
  readInputs,
  recipeNutrition,
} from "../recipes/nutrition.ts";

const identifier = zod.number().int().positive();
const planBatchInput = zod.strictObject({
  mutation_id: zod.uuid(),
  recipe_id: identifier,
  containers: zod.number().int().min(1).max(12),
  template_id: identifier,
  position: zod.number().int().nonnegative(),
  week_start: zod.iso.date().optional(),
  week_revision: identifier.optional(),
});
type PlanBatchInput = zod.output<typeof planBatchInput>;

const nutrientView = zod.strictObject({
  kcal: zod.number().nullable(),
  protein_g: zod.number().nullable(),
  carbs_g: zod.number().nullable(),
  fat_g: zod.number().nullable(),
  fiber_g: zod.number().nullable(),
});
const batchView = zod.strictObject({
  id: identifier,
  recipe_id: identifier,
  recipe_revision: identifier,
  recipe_name: zod.string(),
  slot: zod.string(),
  prep_day: zod.iso.date(),
  containers: identifier,
  container_ids: zod.array(identifier),
  scale: zod.number().positive(),
  food_id: identifier,
  nutrition: nutrientView,
  inputs: zod.array(
    zod.strictObject({
      position: zod.number().int().nonnegative(),
      food_id: identifier.nullable(),
      source_food_id: identifier.nullable(),
      food_name: zod.string(),
      grams: zod.number().nullable(),
      servings: zod.number(),
      amount: zod.string(),
      note: zod.string().nullable(),
    }),
  ),
});
const planBatchOutput = zod.strictObject({
  batch: batchView,
  week_start: zod.iso.date(),
  week_revision: identifier,
  created: zod.boolean(),
});

type ReadyRead = Exclude<RecipeInputRead, { error: OperationError }>;

const gramStep = 5;
const maxAmount = 100_000;

type StoredBatch = Pick<
  NonNullable<ReturnType<typeof selectPrepBatchByMutation>[number]>,
  | "id"
  | "recipe_id"
  | "recipe_revision"
  | "recipe_name"
  | "slot"
  | "scale"
  | "containers"
  | "food_id"
  | "prep_day"
>;

/** The batch as stored: its text and inputs are the snapshots taken when it was planned. */
function batchOf(database: Database, person: Person, batch: StoredBatch) {
  const food = selectFood(database, { user_id: person.id, id: batch.food_id });
  if (!food) throw new Error("Batch food is missing");
  const key = { user_id: person.id, batch_id: batch.id };
  return {
    id: batch.id,
    recipe_id: batch.recipe_id,
    recipe_revision: batch.recipe_revision,
    recipe_name: batch.recipe_name,
    slot: batch.slot,
    prep_day: batch.prep_day,
    containers: batch.containers,
    container_ids: listPrepContainerIds(database, key).map(({ id }) => id),
    scale: batch.scale,
    food_id: batch.food_id,
    nutrition: {
      kcal: food.kcal,
      protein_g: food.protein_g,
      carbs_g: food.carbs_g,
      fat_g: food.fat_g,
      fiber_g: food.fiber_g,
    },
    inputs: listPrepBatchInputs(database, key).map((input) => ({
      position: input.position,
      food_id: input.food_id,
      source_food_id: input.source_food_id,
      food_name: input.food_name,
      grams: input.grams,
      servings: input.servings,
      amount: input.amount_text,
      note: input.note,
    })),
  };
}

/** The same request hashes the same; the mutation id and week revision are left out so a retry after a reread replays. */
function requestHash(input: PlanBatchInput) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        operation: "plan_batch",
        recipe_id: input.recipe_id,
        containers: input.containers,
        template_id: input.template_id,
        position: input.position,
        week_start: input.week_start ?? null,
      }),
    )
    .digest("hex");
}

/** A serving input moves by a quarter serving, never finer than a quarter of its label unit. */
export function servingStep(basisAmount: number) {
  return 0.25 * Math.max(1, 1 / basisAmount);
}

function refuseNoFit(): never {
  throw new OperationError(409, "batch_does_not_fit");
}

function scaledRecipe(
  database: Database,
  person: Person,
  recipe: NonNullable<ReturnType<typeof selectRecipe>>,
  containers: number,
  cap: number,
) {
  const stored = listRecipeInputs(database, { user_id: person.id }).filter(
    (row) => row.recipe_id === recipe.id,
  );
  const values: RecipeInputValue[] = stored.map((row) => ({
    ...(row.food_id === null
      ? { source_food_id: row.source_food_id as number }
      : { food_id: row.food_id }),
    ...(row.grams === null
      ? { servings: row.servings as number }
      : { grams: row.grams }),
  }));
  const reads = readInputs(database, person, values);
  if (recipeNutrition(reads, recipe.containers).total.kcal === 0) refuseNoFit();
  // recipeNutrition refused any input with an error above, so none remain.
  const ready = reads as ReadyRead[];

  const withAmounts = (amounts: readonly number[]) =>
    ready.map((read, index) => ({
      ...read,
      servings:
        stored[index]?.grams === null
          ? (amounts[index] as number)
          : gramsToServings(amounts[index] as number, read.basis, index + 1),
    }));
  const fits = (amounts: readonly number[]) => {
    try {
      const { per_container } = recipeNutrition(
        withAmounts(amounts),
        containers,
      );
      return per_container.kcal !== null && per_container.kcal <= cap;
    } catch (error) {
      if (error instanceof OperationError) return false;
      throw error;
    }
  };
  const result = scaleBatch({
    inputs: ready.map((read, index) => {
      const gram = stored[index]?.grams !== null;
      return {
        baseAmount: gram ? (stored[index]?.grams as number) : read.servings,
        step: gram ? gramStep : servingStep(read.basis.amount),
        baseKcal: (read.food.kcal as number) * read.servings,
      };
    }),
    containers,
    cap,
    fits,
  });
  if (!result.ok) return refuseNoFit();
  result.amounts.forEach((amount, index) => {
    if (amount > maxAmount)
      throw foodPartError("amount_out_of_range", index + 1);
  });
  let nutrition: ReturnType<typeof recipeNutrition>;
  try {
    nutrition = recipeNutrition(withAmounts(result.amounts), containers);
  } catch (error) {
    throw new Error("Accepted batch amounts failed their recheck", {
      cause: error,
    });
  }
  const perContainer = nutrition.per_container.kcal;
  if (perContainer === null || perContainer > cap)
    throw new Error(
      "Accepted batch amounts passed the fit but not the recheck",
    );

  const rows = withAmounts(result.amounts).map((read, index) => {
    const row = stored[index];
    const basis = (ready[index] as ReadyRead).basis;
    const grams =
      row?.grams === null ? null : (result.amounts[index] as number);
    return {
      food_id: row?.food_id ?? null,
      source_food_id: row?.source_food_id ?? null,
      grams,
      servings: read.servings,
      note: row?.note ?? null,
      food_name: ready[index]?.food.name as string,
      amount_text:
        grams === null
          ? servingsText(read.servings, basis)
          : `${quantityText(grams)} g`,
    };
  });
  return { scale: result.scale, rows, nutrition };
}

/** The name carries the prep week: rotation recipes return weekly with different per-container nutrition. */
function batchFoodValues(
  recipeName: string,
  prepDay: string,
  containers: number,
  nutrition: ReturnType<typeof recipeNutrition>,
): OwnedFoodValues {
  const numbers = numbersFrom(nutrition.per_container);
  return {
    ...numbers,
    name: `${recipeName} (${prepDay} batch)`,
    serving_size: 1,
    serving_unit: "container",
    provenance: nutrition.provenance,
    source: `Prep batch: ${recipeName}, ${containers === 1 ? "1 container" : `${containers} containers`}`,
    source_food_id: null,
  };
}

export const planBatchOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  name: "plan_batch",
  method: "POST",
  path: "/api/plan/batch",
  bodyLimit: 1024,
  description:
    "Scale an approved rotation recipe into 1 to 12 equal containers that each fit a slot's kcal share, and save one per-container food. Send a UUID mutation_id, recipe_id, containers, template_id and position (the slot, from read_plan), and the week's week_revision; week_start is optional and defaults like check_week. Amounts round to 5 g or a quarter serving (never finer than a quarter of the label unit) and nutrition is recomputed from them. The batch is planned for the week's first day and advances the week revision. Retrying the same mutation_id with the same request returns the stored batch. Errors: 404 week_not_found, recipe_not_found; 400 week_revision_required, slot_not_found, amount_out_of_range; 409 week_closed, stale_revision, recipe_not_approved, recipe_slot_mismatch, plan_limits_unavailable, batch_does_not_fit, mutation_conflict; an unusable input reports its code and part.",
  input: planBatchInput,
  output: planBatchOutput,
  handler(input, context) {
    const person = operationPerson(context);
    const now = context.clock.now();
    const today = personToday(person, now);
    // Runs the target catch-up outside the write transaction, like the other plan reads.
    const limits = readPlanLimits(
      context.database,
      person,
      now,
      context.config,
      currentPlanSettings(context.database, person.id, today),
    );
    const hash = requestHash(input);
    const mutationId = input.mutation_id.toLowerCase();
    return writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const [prior] = selectPrepBatchByMutation(database, {
        user_id: person.id,
        mutation_id: mutationId,
      });
      if (prior) {
        if (prior.request_hash !== hash)
          throw new OperationError(409, "mutation_conflict");
        return {
          status: 200,
          body: {
            batch: batchOf(database, person, prior),
            week_start: prior.week_start,
            week_revision: prior.week_revision,
            created: false,
          },
        };
      }

      const start =
        input.week_start ?? defaultWeekStart(database, person.id, today);
      const week = start === null ? null : findWeek(database, person.id, start);
      if (!week) throw new OperationError(404, "week_not_found");
      if (input.week_revision === undefined)
        throw new OperationError(400, "week_revision_required");
      if (weekEnd(week.start_day) < today)
        throw new OperationError(409, "week_closed");
      if (week.revision !== input.week_revision)
        throw new OperationError(409, "stale_revision");

      const recipe = selectRecipe(database, {
        user_id: person.id,
        id: input.recipe_id,
      });
      if (!recipe) throw new OperationError(404, "recipe_not_found");
      if (recipe.state !== "approved")
        throw new OperationError(409, "recipe_not_approved");

      const slot = selectTemplateSlots(database, {
        user_id: person.id,
        template_id: input.template_id,
      }).find((candidate) => candidate.position === input.position);
      if (!slot) throw new OperationError(400, "slot_not_found");
      if (slot.name.trim().toLowerCase() !== recipe.slot.trim().toLowerCase())
        throw new OperationError(409, "recipe_slot_mismatch");
      if (limits.kcal_ceiling === null || !(limits.kcal_ceiling > 0))
        throw new OperationError(409, "plan_limits_unavailable");

      const scaled = scaledRecipe(
        database,
        person,
        recipe,
        input.containers,
        (limits.kcal_ceiling * slot.share_bp) / 10_000,
      );
      const food = insertOwnedFood(
        scope,
        person.id,
        batchFoodValues(
          recipe.name,
          week.start_day,
          input.containers,
          scaled.nutrition,
        ),
      );
      // 3.3 must count plan_batch among the writes that return a submitted week to draft.
      const revision = advanceWeekRevision(database, person.id, week.start_day);
      if (revision === null) throw new Error("Week vanished during plan_batch");
      const batch = insertPrepBatch(database, {
        user_id: person.id,
        week_id: week.id,
        recipe_id: recipe.id,
        recipe_revision: recipe.revision,
        recipe_name: recipe.name,
        slot: slot.name,
        scale: scaled.scale,
        containers: input.containers,
        food_id: food.id,
        prep_day: week.start_day,
        week_revision: revision,
        mutation_id: mutationId,
        request_hash: hash,
        created_at: now.toISOString(),
      });
      if (!batch) throw new Error("Batch insert returned no row");
      for (const [position, row] of scaled.rows.entries())
        insertPrepBatchInput(database, {
          user_id: person.id,
          batch_id: batch.id,
          position,
          ...row,
        });
      for (let number = 1; number <= input.containers; number += 1)
        insertPrepContainer(database, {
          user_id: person.id,
          batch_id: batch.id,
          number,
        });
      return {
        status: 201,
        body: {
          batch: batchOf(database, person, {
            id: batch.id,
            recipe_id: recipe.id,
            recipe_revision: recipe.revision,
            recipe_name: recipe.name,
            slot: slot.name,
            scale: scaled.scale,
            containers: input.containers,
            food_id: food.id,
            prep_day: week.start_day,
          }),
          week_start: week.start_day,
          week_revision: revision,
          created: true,
        },
      };
    });
  },
});
