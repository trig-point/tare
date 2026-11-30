import type { z } from "zod";
import { resolveGrocyOwner } from "../grocy/config.ts";
import {
  defineOperation,
  type Operation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import {
  amendGroceryOrder,
  amendGroceryOrderInput,
  groceryOrderMcpLines,
  groceryOrderOutput,
  ignoreGroceryOrderInput,
  type OrderContext,
  recordGroceryOrder,
  recordGroceryOrderInput,
  setGroceryOrderLineIgnored,
} from "./orders.ts";

function orderOperation<Input extends z.ZodType>(
  name: string,
  suffix: string,
  input: Input,
  run: (
    context: OrderContext,
    input: z.output<Input>,
  ) => ReturnType<typeof recordGroceryOrder>,
  callerClass: Operation["callerClass"] = "browser_and_agent",
  mcpInput?: z.ZodType,
) {
  return defineOperation({
    name,
    path: `/api/pantry/groceries/orders${suffix}`,
    method: "POST",
    modes: ["access", "fallback"],
    callerClass,
    admin: false,
    bodyLimit: 49_152,
    input,
    mcpInput,
    output: groceryOrderOutput,
    inputRejection: (error) =>
      error.issues.some(
        (issue) =>
          issue.code === "too_big" &&
          issue.origin === "array" &&
          issue.path[0] === "lines",
      )
        ? new OperationError(400, "grocery_order_too_large")
        : undefined,
    handler(input, context) {
      const { clock, config, database } = context;
      if (!config.grocy) throw new OperationError(503, "pantry_disabled");
      const user_id = operationPerson(context).id;
      if (resolveGrocyOwner(database, config.grocy) !== user_id)
        throw new OperationError(403, "forbidden");
      const body = run(
        {
          database,
          user_id,
          timezone: config.timezone,
          now: clock.now().toISOString(),
          enabled: context.groceryOrderIssuers,
        },
        input,
      );
      return { status: 200, body };
    },
  });
}

export const groceryOrderOperations = [
  orderOperation(
    "record_grocery_order",
    "",
    recordGroceryOrderInput,
    recordGroceryOrder,
    "browser_and_agent",
    recordGroceryOrderInput.extend({ lines: groceryOrderMcpLines }),
  ),
  orderOperation(
    "amend_grocery_order",
    "/amend",
    amendGroceryOrderInput,
    amendGroceryOrder,
    "browser_and_agent",
    amendGroceryOrderInput.extend({ lines: groceryOrderMcpLines }),
  ),
  orderOperation(
    "ignore_grocery_order_line",
    "/lines/ignore",
    ignoreGroceryOrderInput,
    (context, input) => setGroceryOrderLineIgnored(context, input, true),
    "browser",
  ),
  orderOperation(
    "unignore_grocery_order_line",
    "/lines/unignore",
    ignoreGroceryOrderInput,
    (context, input) => setGroceryOrderLineIgnored(context, input, false),
    "browser",
  ),
];
