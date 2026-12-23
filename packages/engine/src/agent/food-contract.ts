import { z } from "zod";
import {
  agentLimitNames,
  agentRequestBytes,
  agentStatuses,
  agentTurnRequest,
} from "./contract.ts";

export const foodRowCaps = { rows: 12, words: 200 } as const;
/** Largest valid request body: the messages plus every row's words and framing. */
export const foodRequestBytes =
  agentRequestBytes + foodRowCaps.rows * (foodRowCaps.words * 4 + 128);

/** `meal` is a meal on hand whose nutrition is not known yet, so it has no food. */
export const foodRowReference = z.strictObject({
  kind: z.enum(["food", "source_food", "meal"]),
  id: z.int().positive(),
});
export type FoodRowReference = z.output<typeof foodRowReference>;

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
  rows: rows(z.strictObject(rowFields)),
});

/** Card rows to read again, without a model turn. */
export const foodRowsRequest = foodTurnRequest.pick({ rows: true });

export const foodTurnRow = z.strictObject({
  ...rowFields,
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
