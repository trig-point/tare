import { z as zod } from "zod";
import { localDay } from "../logging/day.ts";
import {
  foodChoiceEatingOut,
  foodChoiceFields,
  mealReceiptClientId,
} from "../logging/eating-out.ts";
import { intakeReadRow, weightRow } from "../logging/schemas.ts";
import {
  foodSuggestionSchema,
  readFoodSuggestions,
} from "../medications/next-day-food.ts";
import { doseSchema, readDayDoses } from "../medications/read.ts";
import { defineOperation, operationPerson } from "../operations/registry.ts";
import { searchOwnFoods } from "../queries/search-own-foods.ts";
import { searchSourceFoods } from "../queries/search-source-foods.ts";
import { selectTargetNotice } from "../queries/select-target-notice.ts";
import { selectTodayWeights } from "../queries/select-today-weights.ts";
import { targetNoticeSchema } from "../target/operations.ts";
import { readTarget, targetSchema } from "../target/reader.ts";
import { findFood, findFoodInput, findFoodOutput } from "./find-food.ts";
import { foodReference } from "./food-reference.ts";
import { isHoliday } from "./holiday.ts";
import {
  dayRange,
  kcalRangeSchema,
  ledgerSchema,
  readLedgerView,
  remainingFor,
} from "./ledger.ts";
import { roughDay } from "./rough-day.ts";
import { listUsualFoods, usualFoodsOutput } from "./usual-foods.ts";

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;
export const servingLabel = (size: number | null, unit: string | null) =>
  size === null ? null : `${size} ${unit ?? ""}`.trim();

export const dayReadOperations = [
  defineOperation({
    ...shared,
    name: "today",
    method: "GET",
    path: "/api/today",
    input: zod.strictObject({}),
    output: ledgerSchema.extend({
      entries: zod.array(
        intakeReadRow.extend({
          food_choice: zod.object(foodChoiceFields).optional(),
          meal_client_id: zod.string().optional(),
        }),
      ),
      kcal_range: kcalRangeSchema,
      rough_day_kcal: zod.number().nullable(),
      doses: zod.array(doseSchema),
      holiday: zod.boolean(),
      food_suggestions: zod.array(foodSuggestionSchema),
      weights: zod.array(weightRow),
      timezone: zod.string(),
      target: targetSchema,
      target_notice: targetNoticeSchema,
      remaining: zod.strictObject({
        kcal: zod.number().nullable(),
        protein_g: zod.number().nullable(),
      }),
    }),
    handler(_input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const day = localDay(
        now.toISOString(),
        person.timezone,
        person.day_start_hour,
      );
      const ledger = readLedgerView(context.database, person.id, day);
      const target = readTarget(context.database, person, now, context.config);
      const kcal_range = dayRange(
        ledger.entries,
        context.config.tdee.defaultRange,
      );
      return {
        status: 200,
        body: {
          ...ledger,
          holiday: isHoliday(context.database, person.id, day),
          kcal_range,
          rough_day_kcal: roughDay(
            context.database,
            person.id,
            day,
            ledger.totals.kcal.total,
            kcal_range,
            target.adaptive,
            context.config.tdee.windowDays,
          ),
          entries: ledger.entries.map((entry) => ({
            ...entry,
            meal_client_id: mealReceiptClientId(context.database, entry),
            food_choice: foodChoiceEatingOut(
              context.database,
              person.id,
              entry.food_id,
              entry.source_food_id,
            ),
          })),
          doses: readDayDoses(context.database, person, day, now.toISOString()),
          food_suggestions: readFoodSuggestions(
            context.database,
            person,
            day,
            ledger.entries,
          ),
          timezone: person.timezone,
          weights: selectTodayWeights(context.database, {
            user_id: person.id,
            day,
          }),
          target,
          target_notice: selectTargetNotice(context.database, {
            user_id: person.id,
          }),
          remaining: {
            kcal: remainingFor(target, ledger.totals, "kcal"),
            protein_g: remainingFor(target, ledger.totals, "protein_g"),
          },
        },
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "find_food",
    method: "POST",
    path: "/api/foods/find",
    bodyLimit: 8192,
    input: findFoodInput,
    output: findFoodOutput,
    handler(input, context) {
      return {
        status: 200,
        body: findFood(
          context.database,
          operationPerson(context).id,
          input,
          context.execution,
        ),
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "list_usual_foods",
    description:
      "List the foods you logged most in the last 30 days, with the servings you usually log.",
    method: "GET",
    path: "/api/foods/usual",
    input: zod.strictObject({}),
    output: usualFoodsOutput,
    handler(_input, context) {
      const person = operationPerson(context);
      const day = localDay(
        context.clock.now().toISOString(),
        person.timezone,
        person.day_start_hour,
      );
      return {
        status: 200,
        body: listUsualFoods(context.database, person.id, day),
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "search_foods",
    description:
      "Find saved and cached foods whose names contain every word, in any order. Log a result with its reference id as food_id, or as source_food_id when kind is source_food. find_food needs the exact name.",
    method: "POST",
    path: "/api/foods/search",
    bodyLimit: 1024,
    input: zod.strictObject({ name: zod.string().trim().min(1).max(200) }),
    output: zod.strictObject({
      foods: zod.array(
        zod.strictObject({
          reference: foodReference,
          ...foodChoiceFields,
          restaurant: zod.string().nullable(),
          kcal_low: zod.number().nullable(),
          kcal_high: zod.number().nullable(),
          source: zod.enum(["usda", "off"]).nullable(),
          name: zod.string(),
          brand: zod.string().nullable(),
          serving: zod.string().nullable(),
          kcal: zod.number().nullable(),
          protein_g: zod.number().nullable(),
        }),
      ),
    }),
    handler(input, context) {
      const literal = (text: string) => text.replace(/[!%_]/g, "!$&");
      const phrase = literal(input.name);
      const words = JSON.stringify(input.name.split(/\s+/).map(literal));
      const person = operationPerson(context);
      const own = searchOwnFoods(context.database, {
        user_id: person.id,
        words,
        phrase,
      }).map((food) => ({
        reference: { kind: "food" as const, id: food.id },
        ...foodChoiceEatingOut(context.database, person.id, food.id, null),
        source: null,
        restaurant: food.restaurant,
        kcal_low: food.kcal_low,
        kcal_high: food.kcal_high,
        name: food.name,
        brand: null,
        serving: servingLabel(food.serving_size, food.serving_unit),
        kcal: food.kcal,
        protein_g: food.protein_g,
      }));
      const cached = searchSourceFoods(context.database, { words, phrase }).map(
        (food) => ({
          reference: { kind: "source_food" as const, id: food.id },
          ...foodChoiceEatingOut(context.database, person.id, null, food.id),
          source: food.source,
          restaurant: null,
          kcal_low: null,
          kcal_high: null,
          name: food.name,
          brand: food.brand,
          serving: servingLabel(food.serving_size, food.serving_unit),
          kcal: food.kcal,
          protein_g: food.protein_g,
        }),
      );
      return { status: 200, body: { foods: [...own, ...cached] } };
    },
  }),
];
