import { foldName, sameName } from "@tare/nutrition";
import { z } from "zod";
import type { Person } from "../auth/middleware.ts";
import { dayReadOperations, servingLabel } from "../days/operations.ts";
import { localDay } from "../logging/day.ts";
import { foodChoiceEatingOut } from "../logging/eating-out.ts";
import { findReferenceFood } from "../logging/intake.ts";
import { mealKey, mealNutritionState } from "../meal-nutrition/index.ts";
import {
  executeOperation,
  type OperationDependencies,
  type OperationIdentity,
  type OperationOptions,
  operationPerson,
} from "../operations/registry.ts";
import { isDue } from "../orders/index.ts";
import { listDayPlannedItems } from "../plan/items.ts";
import { selectedTemplate } from "../plan/reader.ts";
import { listMealCandidates } from "../queries/orders/list-meal-candidates.ts";
import {
  cleanDish,
  type FoodRowReference,
  type FoodTurnRow,
  foodRowCaps,
  foodRowReference,
  type RowDish,
} from "./food-contract.ts";
import { readDish } from "./food-dish.ts";

export interface FoodToolContext {
  deps: OperationDependencies;
  identity: OperationIdentity;
  call: Pick<OperationOptions, "signal" | "unsafeEgress">;
}

const searchCap = 8;
const searchOperation = dayReadOperations.find(
  ({ name }) => name === "search_foods",
);
const searchBody = z.looseObject({
  foods: z.array(
    z.looseObject({
      reference: z.object({
        kind: z.enum(["food", "source_food"]),
        id: z.int(),
      }),
      name: z.string(),
      brand: z.string().nullable(),
      serving: z.string().nullable(),
      kcal: z.number().nullable(),
      restaurant: z.string().nullable().optional(),
    }),
  ),
});
const referenceKey = ({ kind, id }: FoodRowReference) => `${kind}:${id}`;

/** Meals that have arrived and have units left, oldest delivery first. */
function dueMeals({ database, clock }: OperationDependencies, person: Person) {
  const now = clock.now().toISOString();
  return listMealCandidates(database, { user_id: person.id })
    .filter((meal) => isDue(meal, person, now))
    .map((meal) => ({
      ...meal,
      nutrition: mealNutritionState(database, person.id, meal),
    }));
}
type DueMeal = ReturnType<typeof dueMeals>[number];

/** Today's open planned items, only under the template today shows. */
function plannedToday(
  { database, clock }: OperationDependencies,
  person: Person,
) {
  const now = clock.now();
  const day = localDay(
    now.toISOString(),
    person.timezone,
    person.day_start_hour,
  );
  const { template } = selectedTemplate(database, person, day, now);
  if (!template) return [];
  return listDayPlannedItems(database, {
    user_id: person.id,
    day,
    template_id: template.id,
  }).filter((row) => row.state === "planned");
}

/** The units and planned items that earlier rows of one card already hold. */
export const noClaims = () => ({
  units: new Map<number, number>(),
  items: new Set<number>(),
});
type Claims = ReturnType<typeof noClaims>;

/** One row takes one unit: a planned delivery first, else the oldest with a unit left. */
function onHand(
  deps: OperationDependencies,
  person: Person,
  meals: DueMeal[],
  claims: Claims,
): FoodTurnRow["on_hand"] {
  const left = meals.filter(
    (meal) => meal.quantity > (claims.units.get(meal.id) ?? 0),
  );
  const item = plannedToday(deps, person).find(
    ({ id, order_meal_id }) =>
      !claims.items.has(id) && left.some((meal) => meal.id === order_meal_id),
  );
  // A row past the last unit stays on hand and is refused, never logged as plain food.
  const meal = item
    ? left.find(({ id }) => id === item.order_meal_id)
    : (left[0] ?? meals[0]);
  if (!meal) return null;
  claims.units.set(meal.id, (claims.units.get(meal.id) ?? 0) + 1);
  if (item) claims.items.add(item.id);
  return {
    meal_id: meal.id,
    revision: meal.revision,
    nutrition: meal.nutrition.status,
    planned: item ? { id: item.id, revision: item.revision } : null,
  };
}

export type SentRow = Pick<FoodTurnRow, "words" | "reference" | "servings"> & {
  dish?: RowDish | null | undefined;
};

/** Builds a row from what this person can read now; a reference that no longer resolves is dropped. */
export function readRow(
  deps: OperationDependencies,
  person: Person,
  { dish, ...row }: SentRow,
  claims: Claims,
): FoodTurnRow {
  // A dish row is logged by its dish, never by a food.
  if (dish)
    return {
      words: row.words,
      reference: null,
      servings: null,
      food: null,
      on_hand: null,
      dish: readDish(deps, person.id, dish),
    };
  const empty = { ...row, reference: null, food: null, on_hand: null };
  let { reference } = row;
  if (!reference) return empty;
  const meals = dueMeals(deps, person);
  if (reference.kind === "meal") {
    const mealId = reference.id;
    const meal = meals.find(({ id }) => id === mealId);
    if (!meal) return empty;
    if (meal.nutrition.status !== "known")
      return {
        ...empty,
        reference,
        on_hand: onHand(deps, person, [meal], claims),
      };
    reference = { kind: "food", id: meal.nutrition.food_id };
  }
  const { id } = reference;
  const kind = reference.kind === "source_food" ? "source_food" : "food";
  const food = findReferenceFood(deps.database, person, { kind, id });
  if (!food) return empty;
  const matches =
    kind === "food"
      ? meals.filter(
          ({ nutrition }) =>
            nutrition.status === "known" && nutrition.food_id === id,
        )
      : [];
  return {
    ...row,
    reference,
    food: {
      name: food.name,
      brand: "brand" in food ? food.brand : null,
      serving: servingLabel(food.serving_size, food.serving_unit),
      kcal: food.kcal,
      ...(foodChoiceEatingOut(
        deps.database,
        person.id,
        kind === "food" ? id : null,
        kind === "source_food" ? id : null,
        matches.length > 0,
      ) as { eating_out_default: boolean; can_tag_eating_out: boolean }),
    },
    on_hand: onHand(deps, person, matches, claims),
  };
}

/**
 * The dishes of one proposal, or null when they name two places. A typed range stays
 * with its dish; otherwise the model's whole-dish range, where new, is a guess.
 */
function proposedDishes(
  rows: readonly unknown[],
  carried: readonly FoodTurnRow[],
) {
  const dishes = rows.map((row) => {
    const { dish } = Object(row);
    if (!dish || typeof dish !== "object") return null;
    return cleanDish({ ...dish, guess: true });
  });
  const places = dishes.flatMap((dish) => (dish?.place ? [dish.place] : []));
  const [only] = places;
  if (only && places.some((place) => !sameName(place, only))) return null;
  const earlier = carried.flatMap(({ dish }) => (dish ? [dish] : []));
  // One card is one place, so a new dish takes the card's.
  const cardPlace = earlier.find((dish) => dish.place)?.place;
  return dishes.map((dish, position): RowDish | null => {
    if (!dish) return null;
    const place = dish.place ?? only ?? cardPlace ?? null;
    const index = earlier.findIndex(
      (other) =>
        dish.dish !== null &&
        other.dish !== null &&
        sameName(other.dish, dish.dish),
    );
    const [kept] = index < 0 ? [] : earlier.splice(index, 1);
    // A zero side is no estimate; a missing or reversed one is already blank.
    const guessed =
      dish.low && dish.high ? { low: dish.low, high: dish.high } : null;
    // Only the person replaces what they typed, beside a published dish too.
    const theirs =
      kept?.origin === "typed" ||
      (kept?.origin === "published" && (kept.low ?? kept.high) !== null);
    // A saved echo counts as new: a saved range still wins, and a new place has none.
    const fresh =
      guessed &&
      !theirs &&
      (kept?.origin === "saved" ||
        guessed.low !== kept?.low ||
        guessed.high !== kept.high);
    const { low, high } = Object(Object(rows[position]).dish);
    const unusable = !guessed && (low ?? high ?? null) !== null;
    // A saved range is looked up again; a guess the model failed to replace is dropped.
    const carry =
      kept && kept.origin !== "saved" && !(unusable && kept.origin === "guess")
        ? kept
        : null;
    return {
      ...dish,
      place,
      low: fresh ? guessed.low : (carry?.low ?? null),
      high: fresh ? guessed.high : (carry?.high ?? null),
      guess: Boolean(fresh) || carry?.origin === "guess",
    };
  });
}

/** Due meals that have no food yet, matched the way the food search matches: every word. */
function mealMatches(
  deps: OperationDependencies,
  person: Person,
  words: string[],
) {
  const seen = new Set<string>();
  return dueMeals(deps, person).flatMap((meal) => {
    const name = foldName(meal.name);
    const key = mealKey(meal);
    if (
      meal.nutrition.status === "known" ||
      seen.has(key) ||
      !words.every((word) => name.includes(word))
    )
      return [];
    seen.add(key);
    return [
      {
        reference: { kind: "meal" as const, id: meal.id },
        name: meal.name,
        nutrition: meal.nutrition.status,
      },
    ];
  });
}

/** One row is one meal: whole meals first, then what is left over. */
function mealShares(servings: number) {
  // Rounded so float noise never adds a row for a sliver of a meal.
  const total = Math.round(servings * 1000) / 1000;
  const whole = Math.ceil(total) - 1;
  return [whole, Math.round((total - whole) * 1000) / 1000] as const;
}

const nameWords = (name: string) =>
  foldName(name).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function pluralRetry(name: string) {
  let hasPlural = false;
  const terms = nameWords(name).map((word) => {
    if (word.length < 4 || !word.endsWith("s") || word.endsWith("ss"))
      return { query: word };
    hasPlural = true;
    const singulars = [word.slice(0, -1)];
    if (word.endsWith("es")) singulars.push(word.slice(0, -2));
    if (word.endsWith("ies")) singulars.push(`${word.slice(0, -3)}y`);
    return { query: word.replace(/(?:ies|es|s)$/, ""), singulars };
  });
  if (!hasPlural) return null;
  return {
    query: terms.map(({ query }) => query).join(" "),
    matches(result: { name: string }) {
      const folded = foldName(result.name);
      const words = new Set(nameWords(result.name));
      return terms.every(({ query, singulars }) =>
        singulars
          ? singulars.some((word) => words.has(word))
          : folded.includes(query),
      );
    },
  };
}

/** The two food tools for one turn, holding which references this turn has returned. */
export function foodTools(
  context: FoodToolContext,
  carried: readonly FoodTurnRow[],
) {
  const { deps, identity } = context;
  const person = operationPerson(identity);
  const returned = new Set(
    carried.flatMap(({ reference }) =>
      reference ? [referenceKey(reference)] : [],
    ),
  );
  let proposed: FoodTurnRow[] | null = null;

  async function search(input: { name?: unknown }, signal: AbortSignal) {
    const name =
      typeof input.name === "string" ? input.name.trim().slice(0, 200) : "";
    if (!name) return { error: "name_required" };
    const operation = searchOperation;
    if (!operation) throw new Error("Unknown operation search_foods");
    const lookup = async (query: string) => {
      const { body } = await executeOperation(
        operation,
        { name: query },
        identity,
        deps,
        { ...context.call, signal, skipHomeAssistantRefresh: true },
      );
      signal.throwIfAborted();
      return {
        foods: searchBody.parse(body).foods,
        meals: mealMatches(deps, person, foldName(query).split(/\s+/)),
      };
    };
    let { foods, meals } = await lookup(name);
    if (!foods.length && !meals.length) {
      const retry = pluralRetry(name);
      if (retry) {
        const candidates = await lookup(retry.query);
        foods = candidates.foods.filter(retry.matches);
        meals = candidates.meals.filter(retry.matches);
      }
    }
    const of = (kind: "food" | "source_food") =>
      foods.filter((food) => food.reference.kind === kind);
    const own = of("food");
    const cached = of("source_food");
    const shown = [
      ...own.slice(0, searchCap),
      ...cached.slice(0, searchCap),
    ].map(({ reference, name, brand, serving, kcal, restaurant }) => ({
      reference,
      name,
      brand,
      serving,
      kcal,
      ...(restaurant && { restaurant }),
    }));
    const shownMeals = meals.slice(0, searchCap);
    for (const { reference } of [...shown, ...shownMeals])
      returned.add(referenceKey(reference));
    return {
      foods: shown,
      meals: shownMeals,
      cut:
        own.length > searchCap ||
        cached.length > searchCap ||
        meals.length > searchCap,
    };
  }

  /** Returns an error for the model to correct, or null once the rows are taken. */
  function propose(input: { rows?: unknown }, reply: string) {
    if (proposed !== null) return { error: "already_proposed" };
    const { rows } = input;
    if (!Array.isArray(rows)) return { error: "rows_required" };
    if (rows.length > foodRowCaps.rows)
      return { error: "too_many_rows", max: foodRowCaps.rows };
    if (rows.length === 0 && !reply.trim())
      return { error: "no_rows_answer_in_text" };
    const read: FoodTurnRow[] = [];
    const claims = noClaims();
    let spare = foodRowCaps.rows - rows.length;
    const dishes = proposedDishes(rows, carried);
    if (!dishes) return { error: "one_place_per_card" };
    for (const [index, row] of rows.entries()) {
      const { words, reference, servings } = Object(row);
      const text =
        typeof words === "string"
          ? words.trim().slice(0, foodRowCaps.words).trim()
          : "";
      if (!text) return { error: "row_words_required" };
      const dish = dishes[index];
      if (dish) {
        const sent = { words: text, reference: null, servings: null, dish };
        read.push(readRow(deps, person, sent, claims));
        continue;
      }
      const parsed = foodRowReference.safeParse(reference);
      const sent = {
        words: text,
        reference:
          parsed.success && returned.has(referenceKey(parsed.data))
            ? parsed.data
            : null,
        servings:
          typeof servings === "number" &&
          Number.isFinite(servings) &&
          servings > 0
            ? servings
            : null,
      };
      const [whole, rest] = mealShares(sent.servings ?? 0);
      // Looked up without taking a unit: each row below takes its own.
      const split =
        whole > 0 &&
        whole <= spare &&
        readRow(deps, person, sent, noClaims()).on_hand !== null;
      if (split) spare -= whole;
      const shares = split
        ? [...Array<number>(whole).fill(1), rest]
        : [sent.servings];
      for (const share of shares)
        read.push(readRow(deps, person, { ...sent, servings: share }, claims));
    }
    proposed = read;
    return null;
  }

  return { search, propose, proposed: () => proposed ?? [] };
}
