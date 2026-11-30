import { z } from "zod";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { barcodeFormat, keySchema, mappedView, saveSchema } from "./mapping.ts";

const route = "/api/pantry/groceries/mappings";
const formatField = { barcode_format: barcodeFormat.optional() };
const keyInput = z.strictObject({ key: keySchema, ...formatField });
const common = {
  method: "POST",
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser",
  admin: false,
  bodyLimit: 8_192,
  inputRejection: () => new OperationError(400, "mapping_invalid"),
} as const;

function groceryService(context: OperationContext) {
  if (!context.grocery)
    throw new OperationError(
      503,
      context.config.grocy ? "pantry_unavailable" : "pantry_disabled",
    );
  return context.grocery;
}

export const mappingOperations = [
  defineOperation({
    ...common,
    name: "save_grocery_mapping",
    path: route,
    description: "Save a mapping from a completed grocery request.",
    input: saveSchema.extend(formatField),
    output: mappedView,
    handler({ barcode_format, ...input }, context) {
      const body = groceryService(context).saveMapping(
        operationPerson(context).id,
        input,
        context.execution,
        { formatChoice: barcode_format },
      );
      return { status: 200, body };
    },
  }),
  ...(["ignore", "unignore"] as const).map((action) =>
    defineOperation({
      ...common,
      name: `${action}_grocery_key`,
      path: `${route}/${action}`,
      description:
        action === "ignore"
          ? "Ignore a grocery key."
          : "Restore a grocery key.",
      input: keyInput,
      output: z.strictObject({ key_state: z.enum(["ignored", "active"]) }),
      handler({ key, barcode_format }, context) {
        const service = groceryService(context);
        const userId = operationPerson(context).id;
        const body =
          action === "ignore"
            ? service.ignoreKey(userId, key, barcode_format)
            : service.unignoreKey(userId, key, barcode_format);
        return { status: 200, body };
      },
    }),
  ),
];
