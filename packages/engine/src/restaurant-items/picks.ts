import { z as zod } from "zod";
import { defineOperation, operationPerson } from "../operations/registry.ts";
import { hasRestaurantItems } from "../queries/restaurant-items/has-restaurant-items.ts";
import { selectRestaurantDistances } from "../queries/restaurant-items/select-restaurant-distances.ts";
import { selectRestaurantPicks } from "../queries/restaurant-items/select-restaurant-picks.ts";
import { toppingSaving, toppingSavings } from "./toppings.ts";

const defaultLimit = 20;
const maxLimit = 100;

export const estimateLabel = "Estimate, worth testing";

export function proteinPer100Kcal(
  protein_g: number | null,
  kcal: number | null,
) {
  if (protein_g === null || !kcal) return null;
  return (protein_g / kcal) * 100;
}

export function proteinPerDollar(
  protein_g: number | null,
  price_cents: number | null,
) {
  if (protein_g === null || !price_cents) return null;
  return protein_g / (price_cents / 100);
}

/** Protein per 100 kcal times protein per dollar; null when any input is missing or kcal or price is zero. */
export function valueScore(
  protein_g: number | null,
  kcal: number | null,
  price_cents: number | null,
) {
  const density = proteinPer100Kcal(protein_g, kcal);
  const perDollar = proteinPerDollar(protein_g, price_cents);
  return density === null || perDollar === null ? null : density * perDollar;
}

/** The variant's own price, else the item's empty-variant price when that variant is live. */
export function priceWithFallback(
  price_cents: number | null,
  base_price_cents: number | null,
) {
  return {
    price_cents: price_cents ?? base_price_cents,
    uses_base_price: price_cents === null && base_price_cents !== null,
  };
}

const text = zod.string().trim().min(1).max(200);
const input = zod
  .strictObject({
    place: text.optional(),
    max_miles: zod.number().nonnegative().optional(),
    min_protein_g: zod.number().nonnegative().optional(),
    max_kcal: zod.number().nonnegative().optional(),
    text: text.optional(),
    limit: zod.number().int().min(1).max(maxLimit).default(defaultLimit),
  })
  .refine(
    ({ max_miles, place }) => max_miles === undefined || place !== undefined,
    { message: "max_miles needs place" },
  );

const pick = zod.strictObject({
  item_id: zod.number().int().positive(),
  restaurant: zod.string(),
  item: zod.string(),
  variant: zod.string(),
  price_cents: zod.number().int().nullable(),
  uses_base_price: zod.boolean(),
  kcal: zod.number().nullable(),
  protein_g: zod.number().nullable(),
  score: zod.number().nullable(),
  miles: zod.number().nullable(),
  provenance: zod.enum(["measured", "published", "estimated"]).nullable(),
  source_note: zod.string().nullable(),
  label: zod.string().nullable(),
  savings: zod.array(toppingSaving),
  savings_line: zod.string().nullable(),
});

function byScoreThenName(
  left: { score: number | null; item: string; item_id: number },
  right: typeof left,
) {
  if (left.score !== right.score) {
    if (left.score === null) return 1;
    if (right.score === null) return -1;
    return right.score - left.score;
  }
  if (left.item !== right.item) return left.item < right.item ? -1 : 1;
  return left.item_id - right.item_id;
}

export const listRestaurantPicks = defineOperation({
  name: "list_restaurant_picks",
  description:
    "Rank live restaurant items by protein per 100 kcal times protein per dollar, best first. Filter by saved place, miles from it, minimum protein, maximum kcal and text. Estimated items are worth testing, not known values. A pick may name what leaving off or halving a default topping saves; its kcal and score are for the item as stored. To log such a change, see topping_changes on log_food.",
  method: "POST",
  path: "/api/restaurant-items/picks",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  bodyLimit: 4096,
  skipHomeAssistantRefresh: true,
  input,
  inputIssues: true,
  output: zod.strictObject({
    catalog_empty: zod.boolean(),
    message: zod.string().nullable(),
    picks: zod.array(pick),
  }),
  handler(request, context) {
    const user_id = operationPerson(context).id;
    const { database } = context;
    const rows = selectRestaurantPicks(database, {
      user_id,
      place: request.place ?? null,
      max_miles: request.max_miles ?? null,
      min_protein_g: request.min_protein_g ?? null,
      max_kcal: request.max_kcal ?? null,
      // The escape character matches the query's ESCAPE clause, so the text is never a pattern.
      pattern:
        request.text === undefined
          ? null
          : `%${request.text.replace(/[!%_]/g, "!$&")}%`,
    });
    const distances = new Map(
      request.place === undefined
        ? []
        : selectRestaurantDistances(database, {
            user_id,
            place: request.place,
          }).map((row) => [row.restaurant_id, row.miles]),
    );
    const picks = rows
      .map((row) => {
        const { price_cents, uses_base_price } = priceWithFallback(
          row.price_cents,
          row.base_price_cents,
        );
        return {
          item_id: row.item_id,
          restaurant: row.restaurant_name,
          item: row.item_name,
          variant: row.variant ?? "",
          price_cents,
          uses_base_price,
          kcal: row.kcal,
          protein_g: row.protein_g,
          score: valueScore(row.protein_g, row.kcal, price_cents),
          miles: distances.get(row.restaurant_id) ?? null,
          provenance: row.provenance as
            | "measured"
            | "published"
            | "estimated"
            | null,
          source_note: row.source_note,
          label: row.provenance === "estimated" ? estimateLabel : null,
        };
      })
      .sort(byScoreThenName)
      .slice(0, request.limit)
      .map(({ score, ...rest }) => ({
        ...rest,
        score: score === null ? null : Math.round(score * 100) / 100,
      }));
    const savingsFor = toppingSavings(
      database,
      user_id,
      picks.map((entry) => entry.item_id),
    );
    const withSavings = picks.map((entry) => ({
      ...entry,
      ...savingsFor(entry.item_id, entry.variant),
    }));
    const catalogEmpty =
      picks.length === 0 && !hasRestaurantItems(database, { user_id })?.present;
    const message = catalogEmpty
      ? "No restaurant items yet"
      : picks.length === 0
        ? "No matching items"
        : null;
    return {
      status: 200,
      body: { catalog_empty: catalogEmpty, message, picks: withSavings },
    };
  },
});
