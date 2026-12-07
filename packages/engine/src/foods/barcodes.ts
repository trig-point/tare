import { z } from "zod";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { insertFoodBarcode } from "../queries/insert-food-barcode.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectFoodByBarcode } from "../queries/select-food-by-barcode.ts";
import { normalizeBarcode } from "../sources/off.ts";

export const barcodeInput = z
  .string()
  .regex(/^\d{8,14}$/)
  .transform(normalizeBarcode);

export function attachFoodBarcode(
  scope: WriteScope,
  userId: number,
  foodId: number,
  barcode: string,
  now: string,
) {
  const database = scopeDatabase(scope);
  const existing = selectFoodByBarcode(database, { user_id: userId, barcode });
  if (existing?.id === foodId) return;
  if (existing) throw new OperationError(409, "barcode_already_attached");
  insertFoodBarcode(database, {
    user_id: userId,
    food_id: foodId,
    barcode,
    created_at: now,
  });
}

export const attachBarcodeOperation = defineOperation({
  name: "attach_food_barcode",
  description:
    "Attach a package barcode to your saved food. Repeating the same attachment succeeds. A barcode on another saved food stays there.",
  method: "POST",
  path: "/api/foods/barcode",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  bodyLimit: 1024,
  input: z.strictObject({ food_id: z.int().positive(), barcode: barcodeInput }),
  output: z.strictObject({ food_id: z.int().positive(), barcode: z.string() }),
  handler(input, context) {
    const userId = operationPerson(context).id;
    return writeTransaction(context.database, (scope) => {
      if (
        !selectFood(scopeDatabase(scope), {
          user_id: userId,
          id: input.food_id,
        })
      )
        throw new OperationError(404, "food_not_found");
      attachFoodBarcode(
        scope,
        userId,
        input.food_id,
        input.barcode,
        context.clock.now().toISOString(),
      );
      return { status: 200, body: input };
    });
  },
});
