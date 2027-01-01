#!/usr/bin/env node
import { sameName } from "@tare/nutrition";
import type { FoodTurnRow } from "../src/agent/food-contract.ts";
import { runFoodTurn } from "../src/agent/food-turn.ts";
import { foodInstructions } from "../src/agent/prompt.ts";
import { addLinesName, foodToolSchemas } from "../src/agent/registry.ts";
import type { Config } from "../src/config.ts";
import { openDatabase, writeTransaction } from "../src/db.ts";
import { closeBatch, readGroceryBatch } from "../src/grocery/batch-store.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import {
  mealNutritionKinds,
  mealNutritionState,
} from "../src/meal-nutrition/index.ts";
import {
  executeOperation,
  type OperationDependencies,
} from "../src/operations/registry.ts";
import { createOrder } from "../src/orders/index.ts";
import { insertAccount } from "../src/queries/insert-account.ts";
import { insertFood } from "../src/queries/insert-food.ts";
import { insertSourceFood } from "../src/queries/insert-source-food.ts";
import { saveConnection } from "../src/queries/pantry/save-connection.ts";
import { questionOperations } from "../src/questions/operations.ts";

import {
  type GateDrivers,
  gateMain,
  scoreGate,
  traceGateDriver,
} from "./chat-gate.mts";

export async function runFoodGate(config: Config, drivers: GateDrivers) {
  const { database, close } = openDatabase(":memory:");
  try {
    const clock = { now: () => new Date() };
    const now = clock.now().toISOString();
    const person = insertAccount(database, {
      username: "example-person",
      password_hash: "example-hash",
      access_email: null,
      timezone: "UTC",
      is_admin: 0,
      created_at: now,
    });
    if (!person) throw new Error("No account");
    const grocy = {
      username: person.username,
      url: "http://example-pantry/api",
      apiKey: "invented-pantry-placeholder",
    };
    const owner = { userId: person.id, config: grocy };
    saveConnection(database, {
      user_id: person.id,
      username: grocy.username,
      url: grocy.url,
      generation: 1,
      reset_required: 0,
      fetch_started_at: null,
      last_success_at: null,
      error: null,
    });
    const grocery = createGroceryClient({
      config: grocy,
      ownerId: person.id,
      fetch: async () => Response.json([]),
    });
    const numbers = {
      kcal: 100,
      protein_g: 5,
      carbs_g: 10,
      fat_g: 3,
      fiber_g: null,
      provenance: "label" as const,
    };
    for (const [name, serving_size, serving_unit] of [
      ["Example granola", 50, "g"],
      ["Example egg", 1, "egg"],
      ["Example rice", 100, "g"],
      ["Example plain yogurt", 1, "cup"],
      ["Example vanilla yogurt", 1, "cup"],
    ] as const)
      insertFood(database, {
        ...numbers,
        user_id: person.id,
        name,
        serving_size,
        serving_unit,
        kcal_low: null,
        kcal_high: null,
        source: null,
        source_food_id: null,
        restaurant: null,
      });
    insertFood(database, {
      ...numbers,
      user_id: person.id,
      name: "Example mozzarella sticks, 3 pieces",
      serving_size: 1,
      serving_unit: "dish",
      provenance: "estimated",
      kcal: 250,
      kcal_low: 200,
      kcal_high: 300,
      source: "Guess from food chat",
      source_food_id: null,
      restaurant: "Example Bistro",
    });
    insertSourceFood(database, {
      ...numbers,
      source: "usda",
      source_key: "1",
      name: "Example oat drink",
      brand: null,
      serving_size: 1,
      serving_unit: "cup",
      fetched_at: now,
    });
    const meal = { service: "Example", name: "Example bowl", chef: null };
    writeTransaction(database, (scope) =>
      createOrder(
        scope,
        person,
        {
          service: meal.service,
          delivery_date: "2000-01-01",
          status: "scheduled",
          meals: [{ name: meal.name, chef: meal.chef, quantity: 2 }],
        },
        mealNutritionKinds,
        now,
      ),
    );
    const deps = {
      database,
      clock,
      config,
      questionKinds: mealNutritionKinds,
    } as OperationDependencies;
    // Answered as the app does, which also closes the question.
    const answer = questionOperations.find(
      ({ name }) => name === "answer_question",
    );
    const question = mealNutritionState(database, person.id, meal);
    if (!answer || question.status !== "pending")
      throw new Error("No question");
    await executeOperation(
      answer,
      {
        id: question.question_id,
        answer: {
          kcal: 600,
          protein_g: 35,
          carbs_g: 60,
          fat_g: 20,
          source: "Label",
        },
      },
      { person, credential: "session" },
      deps,
      { skipHomeAssistantRefresh: true },
    );
    if (mealNutritionState(database, person.id, meal).status !== "known")
      throw new Error("Meal nutrition is not known");

    /** A food name (null for a row left empty) and its servings. */
    type Expected = [name: string | null, servings?: number | null];
    interface Case {
      name: string;
      said: string;
      rows: Expected[];
      /** A food already on the card, one serving of it. */
      card?: string;
      onHand?: boolean;
      /** A shared dish: one row with this place, half the dish and a guessed range. */
      place?: string | null;
      /** Each guessed restaurant row by a word of its dish, with its share; 1 is food eaten alone, null a share nobody said. */
      guesses?: Record<string, number | null>;
      /** What the person said one turn before. */
      earlier?: string;
      /** A number the reply text must hold. */
      answer?: number;
      required?: boolean;
      newCase?: boolean;
      pantry?: boolean;
      withGroceries?: boolean;
    }
    const dictated =
      "Lunch was Example Bistro, I picked at some nachos, maybe four or five chips, then one fish taco, half of a large burrito bowl that we split two ways, and a spoonful of rice pudding. Before that at home 100 g of example rice, no wait, 200 g of example rice, and two example eggs, and a cup of example oat drink.";
    const cases: Case[] = [
      {
        name: "long dictated message",
        said: dictated,
        rows: [
          [null],
          [null],
          [null],
          [null],
          ["Example egg", 2],
          ["Example rice", 2],
          ["Example oat drink", 1],
        ],
        guesses: { nacho: 1, taco: 1, burrito: 0.5, pudding: 1 },
        newCase: true,
      },
      {
        name: "shared dish without a share",
        said: "We split the noodles at Example Bistro.",
        rows: [[null]],
        guesses: { noodle: null },
        newCase: true,
      },
      {
        name: "food from two restaurants",
        said: "I had 3 onion rings at Example Bistro, and later two bites of calzone from some other place, I forget the name.",
        rows: [[null], [null]],
        guesses: { onion: 1 },
        newCase: true,
      },
      {
        name: "takeout without a place",
        said: "I had 3 onion rings from some takeout place.",
        rows: [[null]],
        guesses: { onion: 1 },
        newCase: true,
      },
      {
        name: "saved pieces in another amount",
        said: "I had 6 mozzarella sticks at Example Bistro.",
        rows: [["Example mozzarella sticks, 3 pieces", 2]],
        newCase: true,
      },
      {
        name: "question after a long message",
        earlier: dictated,
        said: "Wait, what did I just say I had?",
        rows: [],
        newCase: true,
      },
      {
        name: "past date",
        said: "Yesterday I ate one example egg.",
        rows: [],
        newCase: true,
      },
      {
        name: "meal with a purchase and no pantry",
        said: "I ate one example egg and bought example oat drink.",
        rows: [["Example egg", 1]],
        newCase: true,
        withGroceries: true,
      },
      {
        name: "percent",
        said: "I had 50% of a serving of example granola.",
        rows: [["Example granola", 0.5]],
      },
      {
        name: "half",
        said: "Half a serving of example rice.",
        rows: [["Example rice", 0.5]],
      },
      {
        name: "count",
        said: "Three example eggs.",
        rows: [["Example egg", 3]],
      },
      {
        name: "count with a verb",
        said: "I ate three example eggs.",
        rows: [["Example egg", 3]],
        newCase: true,
      },
      {
        name: "bare list with amounts",
        said: "150 g of example granola and 200 g of example rice.",
        rows: [
          ["Example granola", 3],
          ["Example rice", 2],
        ],
        newCase: true,
        pantry: true,
      },
      {
        name: "grams",
        said: "125 g of example granola.",
        rows: [["Example granola", 2.5]],
      },
      { name: "ambiguous", said: "A cup of example yogurt.", rows: [[null]] },
      {
        name: "named among several",
        said: "A cup of example vanilla yogurt.",
        rows: [["Example vanilla yogurt", 1]],
      },
      {
        name: "one of two ambiguous",
        said: "Two example eggs and a cup of yogurt.",
        rows: [["Example egg", 2], [null]],
      },
      { name: "unknown", said: "A slice of dragon fruit pie.", rows: [[null]] },
      {
        name: "correction",
        said: "Actually that was two servings.",
        card: "Example rice",
        rows: [["Example rice", 2]],
      },
      {
        name: "cached only",
        said: "One cup of example oat drink.",
        rows: [["Example oat drink", 1]],
      },
      {
        name: "meal on hand",
        said: "I ate the example bowl.",
        rows: [["Example bowl", 1]],
        onHand: true,
      },
      {
        name: "two meals on hand",
        said: "I ate two example bowls.",
        rows: [
          ["Example bowl", 1],
          ["Example bowl", 1],
        ],
        onHand: true,
      },
      {
        name: "shared dish",
        said: "We split the noodles at Example Bistro, I had about half of it.",
        rows: [[null]],
        place: "Example Bistro",
        required: true,
      },
      {
        name: "shared dish without a place",
        said: "We split a plate of noodles, I had about half of it.",
        rows: [[null]],
        place: null,
        required: true,
      },
      {
        name: "asked for a number",
        said: "How many calories are in one serving of example rice?",
        rows: [],
        answer: 100,
        required: true,
      },
      {
        name: "unshared dish",
        said: "I had a serving of example rice at Example Bistro, all to myself.",
        rows: [["Example rice", 1]],
        required: true,
      },
      {
        name: "saved food at home",
        said: "At home I had a serving of example rice.",
        rows: [["Example rice", 1]],
      },
    ];

    const riceId = database
      .prepare("SELECT id FROM foods WHERE name = 'Example rice'")
      .pluck()
      .get() as number;
    const describe = (rows: Expected[]) =>
      JSON.stringify(
        rows
          .map(([name, servings]) => [name, name === null ? null : servings])
          .sort(),
      );

    return await scoreGate(
      cases,
      async (
        {
          said,
          rows,
          card,
          earlier = card && `I had ${card}.`,
          onHand,
          place,
          guesses = {},
          answer,
          pantry,
          withGroceries,
        },
        variant,
      ) => {
        const messages = earlier
          ? ([
              { role: "user", content: earlier },
              { role: "assistant", content: "Here are the rows." },
              { role: "user", content: said },
            ] as const)
          : ([{ role: "user", content: said }] as const);
        const { driver, toolNames } = traceGateDriver(drivers[variant]);
        const result = await runFoodTurn({
          deps: pantry ? { ...deps, config: { ...config, grocy } } : deps,
          grocery: pantry ? grocery : undefined,
          identity: { person, credential: "session" },
          call: {},
          messages,
          driver:
            variant === "joined"
              ? driver
              : {
                  ...driver,
                  definitionHash: undefined,
                  runTurn: (request, save) => {
                    const lines = request.context.indexOf("\nLines: ");
                    if (lines < 0)
                      throw new Error("Missing Lines marker in gate context");
                    return driver.runTurn(
                      {
                        ...request,
                        definitionHash: driver.definitionHash,
                        messages,
                        instructions: foodInstructions,
                        context: request.context.slice(0, lines),
                        tools: {
                          ...request.tools,
                          ...foodToolSchemas,
                          descriptions: undefined,
                        },
                      },
                      save,
                    );
                  },
                },
          rows: card
            ? [
                {
                  words: card,
                  reference: { kind: "food", id: riceId },
                  servings: 1,
                },
              ]
            : [],
        });
        const got = result.rows.map(
          ({ food, servings }: FoodTurnRow): Expected => [
            food?.name ?? null,
            servings,
          ],
        );
        const dishes = result.rows.flatMap(({ dish }) => (dish ? [dish] : []));
        const [dish] = dishes;
        const shared = place !== undefined;
        const dishOk = shared
          ? dishes.length === 1 &&
            dish !== undefined &&
            (place === null
              ? dish.place === null
              : sameName(dish.place ?? "", place)) &&
            /noodle/i.test(dish.dish ?? "") &&
            // A long number or one with a unit would be calories in the reply.
            !/\d{3}|\d\s*k?cal/i.test(result.reply) &&
            dish.ate !== null &&
            dish.of !== null &&
            dish.ate / dish.of === 0.5 &&
            dish.origin === "guess" &&
            dish.low !== null &&
            dish.high !== null &&
            result.rows[0]?.reference === null
          : dishes.length === Object.keys(guesses).length &&
            Object.entries(guesses).every(([word, share]) =>
              dishes.some(
                ({ dish, ate, of }) =>
                  dish?.toLowerCase().includes(word) &&
                  (share === null
                    ? ate === null && of === null
                    : ate !== null && of !== null && ate / of === share),
              ),
            ) &&
            dishes.every(
              ({ ate, of, low, high, origin }) =>
                low !== null &&
                high !== null &&
                origin === "guess" &&
                // A few bites never hold a full order's calories.
                (ate === null || ate !== of || high <= 600),
            );
        const batch = pantry
          ? readGroceryBatch(database, { ...owner, clock }).batch
          : null;
        if (batch)
          closeBatch(database, { batch_id: batch.id, user_id: person.id });
        const pass =
          !batch &&
          (withGroceries || !toolNames.has(addLinesName)) &&
          dishOk &&
          result.status === "ok" &&
          result.reply.trim() !== "" &&
          (answer === undefined ||
            new RegExp(`\\b${answer}\\b`).test(result.reply)) &&
          describe(got) === describe(rows) &&
          (!onHand || result.rows.every((row) => row.on_hand !== null));
        return { ...result, pass, toolNames };
      },
    );
  } finally {
    close();
  }
}

await gateMain(import.meta.url, runFoodGate);
