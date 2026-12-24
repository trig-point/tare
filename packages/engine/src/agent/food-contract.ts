import { z } from "zod";
import {
  agentLimitNames,
  agentRequestBytes,
  agentStatuses,
  agentTurnRequest,
} from "./contract.ts";

export const foodRowCaps = { rows: 12, words: 200 } as const;
/** The longest place or dish name, and the most a guessed or typed range may reach. */
export const dishCaps = { text: 120, kcal: 10_000 } as const;
/** Largest valid request body: the messages plus every row's words and framing. */
export const foodRequestBytes =
  agentRequestBytes +
  foodRowCaps.rows * (foodRowCaps.words * 4 + dishCaps.text * 2 * 4 + 256);

/** `meal` is a meal on hand whose nutrition is not known yet, so it has no food. */
export const foodRowReference = z.strictObject({
  kind: z.enum(["food", "source_food", "meal"]),
  id: z.int().positive(),
});
export type FoodRowReference = z.output<typeof foodRowReference>;

const text = z.string().nullable();
const amount = z.number().nullable();

/** A shared restaurant dish on the card; null is a blank field. The range is for the whole dish. */
export const rowDish = z.strictObject({
  place: text,
  dish: text,
  low: amount,
  high: amount,
  ate: amount,
  of: amount,
  /** The range is the model's guess; absent once the person edits it. */
  guess: z.boolean().optional(),
});
export type RowDish = z.output<typeof rowDish>;

/** Blanks what is unsaid or out of bounds, so a bad value never refuses the turn. */
export function cleanDish(sent: object): RowDish {
  const value = Object(sent);
  const name = (field: unknown) => {
    const trimmed = typeof field === "string" ? field.trim() : "";
    return trimmed && trimmed.length <= dishCaps.text ? trimmed : null;
  };
  const bound = (field: unknown) =>
    Number.isInteger(field) &&
    (field as number) >= 0 &&
    (field as number) <= dishCaps.kcal
      ? (field as number)
      : null;
  const share = (field: unknown) =>
    Number.isFinite(field) && (field as number) > 0 ? (field as number) : null;
  let low = bound(value.low);
  let high = bound(value.high);
  if (low !== null && high !== null && low > high) low = high = null;
  let ate = share(value.ate);
  let of = share(value.of);
  if (ate !== null && of !== null && ate > of) ate = of = null;
  return {
    place: name(value.place),
    dish: name(value.dish),
    low,
    high,
    ate,
    of,
    ...(value.guess === true &&
      low !== null &&
      high !== null && { guess: true }),
  };
}

const macro = z.number().nullable();
export const dishOrigins = ["guess", "typed", "saved", "published"] as const;
/** A dish as the server read it against the person's saved dishes. */
export const readDishFields = rowDish.extend({
  /** Set by the server, never the model. */
  origin: z.enum(dishOrigins).nullable(),
  /** A published dish, which a sent range never changes. */
  published: z.strictObject({ kcal: z.number().nullable() }).nullable(),
  /** The estimate a write with no range reuses. */
  saved: z.strictObject({ low: z.number(), high: z.number() }).nullable(),
  /** The estimate a sent range replaces, with the macros to send back with it. */
  overwrite: z
    .strictObject({
      protein_g: macro,
      carbs_g: macro,
      fat_g: macro,
      fiber_g: macro,
    })
    .nullable(),
});
export type ReadDish = z.output<typeof readDishFields>;

const rowFields = {
  words: z.string().trim().min(1).max(foodRowCaps.words),
  reference: foodRowReference.nullable(),
  servings: z.number().positive().nullable(),
};
const rows = <Row extends z.ZodType>(row: Row) =>
  z.array(row).max(foodRowCaps.rows);

export const foodTurnRequest = z.strictObject({
  messages: agentTurnRequest.shape.messages,
  /** The rows on the card now; empty before the first proposal. */
  rows: rows(
    z.strictObject({ ...rowFields, dish: rowDish.nullable().optional() }),
  ),
});

/** Card rows to read again, without a model turn. */
export const foodRowsRequest = foodTurnRequest.pick({ rows: true });

export const foodTurnRow = z.strictObject({
  ...rowFields,
  dish: readDishFields.nullable().optional(),
  /** Read from the person's data by the server, never from the model. */
  food: z
    .strictObject({
      name: z.string(),
      brand: z.string().nullable(),
      serving: z.string().nullable(),
      kcal: z.number().nullable(),
      eating_out_default: z.boolean(),
      can_tag_eating_out: z.boolean(),
    })
    .nullable(),
  on_hand: z
    .strictObject({
      meal_id: z.int().positive(),
      revision: z.int(),
      nutrition: z.enum(["known", "pending", "unknown"]),
      /** Today's open planned item for this meal. */
      planned: z
        .strictObject({ id: z.int().positive(), revision: z.int() })
        .nullable(),
    })
    .nullable(),
});
export type FoodTurnRow = z.output<typeof foodTurnRow>;
export const foodRowsResult = z.strictObject({ rows: rows(foodTurnRow) });

export const foodTurnStatuses = agentStatuses.filter(
  (status) => status !== "batch_changed",
);
/** `ok` with no rows is a text-only reply: the card keeps its rows, never clears. */
export const foodTurnResult = z
  .strictObject({
    status: z.enum(foodTurnStatuses),
    reply: z.string(),
    limit: z.enum(agentLimitNames).nullable(),
    rows: rows(foodTurnRow),
  })
  .refine(
    (result) =>
      (result.status === "ok") ===
        (result.reply.trim() !== "" || result.rows.length > 0) &&
      (result.status === "limit_reached") === (result.limit !== null),
  );
export type FoodTurnResult = z.output<typeof foodTurnResult>;
