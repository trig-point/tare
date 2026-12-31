import type { Database } from "better-sqlite3";
import type { z } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import type { createGrocyClient, GrocyResult } from "../grocy/client.ts";
import type { GrocyConfig } from "../grocy/config.ts";
import { OperationError } from "../operations/registry.ts";
import { deleteRecipeLink } from "../queries/pantry/delete-recipe-link.ts";
import { listRecipeLinks } from "../queries/pantry/list-recipe-links.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { saveRecipeLink } from "../queries/pantry/save-recipe-link.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectSourceFood } from "../queries/select-source-food.ts";
import type { pantryError } from "./availability.ts";
import {
  assembleRecipes,
  type recipeLinkInput,
  recipeNutrition,
} from "./recipes.ts";
import type { pantryRecipesOutput as PantryRecipesOutputSchema } from "./service.ts";

export function createRecipeService({
  database,
  config,
  clock,
  owner,
  client,
  authorize,
  ensure,
  connection,
  referenced,
  ok,
  ReadFailure,
  pantryRecipesOutput,
}: {
  database: Database;
  config: GrocyConfig | null;
  clock: { now(): Date };
  owner: number;
  client: Pick<
    ReturnType<typeof createGrocyClient>,
    | "recipes"
    | "recipePositions"
    | "catalog"
    | "fulfillment"
    | "units"
    | "conversions"
  >;
  authorize: (userId: number) => void;
  ensure: (generation: number) => void;
  connection: () => { generation: number };
  referenced: (
    database: Database,
    userId: number,
    input: z.infer<typeof recipeLinkInput>,
  ) => boolean;
  ok: <Value>(result: GrocyResult<Value> | undefined) => Value;
  ReadFailure: new (
    detail: z.infer<typeof pantryError>,
  ) => Error & { detail: z.infer<typeof pantryError> };
  pantryRecipesOutput: typeof PantryRecipesOutputSchema;
}) {
  type PantryError = z.infer<typeof pantryError>;
  async function recipes(userId: number) {
    authorize(userId);
    const empty = {
      generation: null,
      fetched_at: null,
      error: null,
      deducts_stock: false,
      recipes: [],
    };
    if (!config)
      return pantryRecipesOutput.parse({ ...empty, state: "disabled" });
    const row = readConnection(database);
    if (!row) throw new Error("Pantry connection missing");
    const { generation } = row;
    if (row.reset_required)
      return pantryRecipesOutput.parse({
        ...empty,
        state: "reset_required",
        generation,
      });
    ensure(generation);
    const fetchedAt = clock.now().toISOString();
    const settled = async <Value>(
      work: Promise<GrocyResult<Value> | undefined>,
    ) => {
      const value = ok(await work);
      ensure(generation);
      return value;
    };
    let assembled: ReturnType<typeof assembleRecipes> = null;
    let error: PantryError = { reason: "invalid_response" };
    try {
      assembled = assembleRecipes({
        recipes: await settled(client.recipes(owner)),
        positions: await settled(client.recipePositions(owner)),
        products: await settled(client.catalog(owner)),
        fulfillment: await settled(client.fulfillment(owner)),
        units: await settled(client.units(owner)),
        conversions: await settled(client.conversions(owner)),
      });
    } catch (caught) {
      if (!(caught instanceof ReadFailure)) throw caught;
      error = caught.detail;
    }
    ensure(generation);
    if (!assembled)
      return pantryRecipesOutput.parse({
        ...empty,
        state: "unavailable",
        generation,
        fetched_at: fetchedAt,
        error,
      });
    const links = new Map(
      listRecipeLinks(database, { user_id: userId, generation }).map((row) => [
        row.recipe_id,
        row,
      ]),
    );
    return pantryRecipesOutput.parse({
      ...empty,
      state: "ready",
      generation,
      fetched_at: fetchedAt,
      recipes: assembled.map((recipe) => {
        const saved = links.get(recipe.recipe_id);
        const food =
          saved &&
          (saved.reference_kind === "food"
            ? selectFood(database, { user_id: userId, id: saved.reference_id })
            : selectSourceFood(database, { id: saved.reference_id }));
        return {
          ...recipe,
          nutrition: recipeNutrition(
            saved,
            recipe.desired_servings,
            food ?? null,
          ),
        };
      }),
    });
  }
  async function saveLink(
    userId: number,
    input: z.infer<typeof recipeLinkInput>,
  ) {
    authorize(userId);
    const { generation } = connection();
    if (!referenced(database, userId, input))
      throw new OperationError(404, "food_not_found");
    const catalog = await client.recipes(owner);
    ensure(generation);
    let desiredServings: number | null | undefined;
    try {
      desiredServings = ok(catalog).find(
        (recipe) => recipe.id === input.recipe_id && recipe.type === "normal",
      )?.desired_servings;
    } catch {
      throw new OperationError(503, "pantry_read_failed");
    }
    if (desiredServings === undefined)
      throw new OperationError(404, "pantry_recipe_missing");
    if (desiredServings === null || !(desiredServings > 0))
      throw new OperationError(409, "pantry_recipe_servings_invalid");
    const link = {
      reference_kind: input.reference_kind,
      reference_id: input.reference_id,
      servings: input.servings,
      desired_servings_at_link: desiredServings,
    };
    writeTransaction(database, (scope) => {
      const database = scopeDatabase(scope);
      ensure(generation);
      if (!referenced(database, userId, input))
        throw new OperationError(404, "food_not_found");
      saveRecipeLink(database, {
        ...link,
        user_id: userId,
        generation,
        recipe_id: input.recipe_id,
      });
    });
    return { recipe_id: input.recipe_id, link };
  }
  return {
    recipes,
    saveLink,
    removeLink(userId: number, recipeId: number) {
      authorize(userId);
      if (!config) return { outcome: "disabled" as const };
      const row = readConnection(database);
      if (!row) throw new Error("Pantry connection missing");
      if (row.reset_required) return { outcome: "reset_required" as const };
      const { changes } = writeTransaction(database, (scope) =>
        deleteRecipeLink(scopeDatabase(scope), {
          user_id: userId,
          generation: row.generation,
          recipe_id: recipeId,
        }),
      );
      return {
        outcome: changes ? ("deleted" as const) : ("not_found" as const),
      };
    },
  };
}
