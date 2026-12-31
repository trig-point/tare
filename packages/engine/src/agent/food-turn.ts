import { randomUUID } from "node:crypto";
import { z } from "zod";
import { operationPerson } from "../operations/registry.ts";
import {
  type AgentDriver,
  type AgentMessage,
  type AgentToolSchemas,
  turnBudget,
} from "./driver.ts";
import {
  type FoodTurnResult,
  type FoodTurnRow,
  foodRowCaps,
  foodRowReference,
  rowDish,
} from "./food-contract.ts";
import {
  type FoodToolContext,
  foodTools,
  noClaims,
  readRow,
  type SentRow,
} from "./food-tools.ts";
import { createAgentDriver } from "./own-key-driver.ts";
import {
  agentEgress,
  agentUnavailable,
  resolveAgentSettings,
} from "./settings.ts";

export const foodInstructions = [
  "You turn what the person ate into rows.",
  "Search for each food; if a search finds nothing, try fewer words.",
  "Use only references a search returned or the current rows carry.",
  "Take a single own match (kind food), else a single cached match (kind source_food).",
  "If no food matches, use reference null.",
  "If a search returns several foods of that kind, use one only when the person's words name it and rule out the others; otherwise use reference null, even when one seems likely. The person then picks.",
  "A search result under meals is a meal on hand with no nutrition yet: use its reference.",
  "Give servings in the food's own serving; use null when you cannot convert the portion.",
  "The only nutrition you may supply is a shared dish's low and high; never invent any other.",
  "Then call propose_entries once with every food.",
  "When the person corrects the rows, propose the full list again.",
  "A restaurant dish the person shared is a dish row, even when a search finds a saved food: fill dish, place, and ate of of (their share, such as 1 of 2), with reference and servings null.",
  "For a dish row, low and high are your guess of the whole dish's calories, not the person's share; keep a current row's low and high unless the dish changes, guess for any named dish, even a generic one or one with no place, widening the range when unsure, and use null for both only when the dish is not named.",
  "Fill a share or place only as the person said it, and never invent one; copy a saved result's name and restaurant only when the person named that place.",
  "Give no other calorie or macro numbers in rows, and never state a shared dish's calories in your reply text.",
  "For every other row, dish is null.",
  "This chat logs today only: when the person names another day, say so in text and propose no rows.",
].join(" ");

// Loose on purpose: the handlers enforce the bounds, so a miss does not fail the turn.
export const foodToolSchemas: AgentToolSchemas = {
  schemas: {
    search_foods: z.object({ name: z.unknown() }),
    propose_entries: z.object({ rows: z.unknown() }),
  },
  parameters: {
    search_foods: z.strictObject({ name: z.string() }),
    propose_entries: z.strictObject({
      rows: z
        .array(
          z.strictObject({
            words: z.string(),
            reference: foodRowReference.nullable(),
            servings: z.number().nullable(),
            dish: rowDish.omit({ guess: true }).nullable(),
          }),
        )
        .max(foodRowCaps.rows),
    }),
  },
};

/** Reads a card's rows in order, so two rows never take the same unit of a meal. */
export function readRows(
  deps: FoodToolContext["deps"],
  person: Parameters<typeof readRow>[1],
  rows: readonly SentRow[],
) {
  const claims = noClaims();
  return rows.map((row) => readRow(deps, person, row, claims));
}

export async function runFoodTurn(
  input: FoodToolContext & {
    messages: readonly AgentMessage[];
    rows: readonly SentRow[];
    fetcher?: typeof fetch;
    driver?: AgentDriver;
  },
): Promise<FoodTurnResult> {
  const { deps, identity } = input;
  const { config, clock } = deps;
  const finish = (
    status: FoodTurnResult["status"],
    reply = "",
    limit: FoodTurnResult["limit"] = null,
    rows: FoodTurnRow[] = [],
  ): FoodTurnResult => ({ status, reply, limit, rows });
  const person = operationPerson(identity);
  const { model, view } = resolveAgentSettings(deps, person.id);
  const unsafe = agentEgress(config, model);
  const driver =
    input.driver ?? (model && createAgentDriver(model, unsafe, input.fetcher));
  if (!driver) return finish(agentUnavailable(view));

  const budget = turnBudget(
    clock,
    input.call.signal ?? new AbortController().signal,
  );
  const carried = readRows(deps, person, input.rows);
  const tools = foodTools(
    { deps, identity, call: { signal: budget.signal, unsafeEgress: unsafe } },
    carried,
  );
  const current = carried.map(({ words, reference, servings, food, dish }) => ({
    words,
    reference,
    servings,
    name: food?.name ?? null,
    // Picked by field: saved macros never reach the model.
    ...(dish && {
      dish: {
        place: dish.place,
        dish: dish.dish,
        low: dish.low,
        high: dish.high,
        ate: dish.ate,
        of: dish.of,
      },
    }),
  }));
  const result = await driver.runTurn(
    {
      messageId: randomUUID(),
      instructions: foodInstructions,
      context: `Current rows: ${JSON.stringify(current)}`,
      tools: {
        ...foodToolSchemas,
        skipAfterRefusal: "propose_entries",
        execute: async (name, toolInput, { reply, signal }) => {
          if (name === "propose_entries") {
            const error = tools.propose(toolInput as object, reply);
            return {
              output: error ?? { accepted: true },
              endTurn: error === null,
            };
          }
          return {
            output: await tools.search(toolInput as object, signal),
            endTurn: false,
          };
        },
      },
      messages: input.messages,
      budget,
    },
    () => {},
  );
  const answer = finish(
    // Only the grocery tool set has a check, so the loop cannot report a changed batch here.
    result.status as FoodTurnResult["status"],
    result.reply,
    result.limit,
    result.status === "ok" ? tools.proposed() : [],
  );
  // The rows were read after the model's last request, so they are checked here.
  return unsafe(JSON.stringify(answer)) ? finish("agent_failed") : answer;
}
