import { z } from "zod";
import { resolveGrocyOwner } from "../grocy/config.ts";
import {
  defineOperation,
  type Operation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import {
  confirmGroceryOrder,
  confirmOrderInput,
  confirmOrderOutput,
} from "./order-freeze.ts";
import {
  listGroceryOrder,
  listGroceryOrders,
  listOrderInput,
  listOrderOutput,
  orderIndexOutput,
  previewOrderInput,
  previewOrderOutput,
} from "./order-preview.ts";
import { readReservedGrocery, reservedOrderOutput } from "./order-reserved.ts";
import {
  attachInput,
  attachSetup,
  detachSetup,
  scanInput,
  scanLine,
  stageInput,
  stageOutput,
  stageSetup,
} from "./order-setups.ts";
import { previewGroceryOrder } from "./order-snapshots.ts";
import {
  amendGroceryOrder,
  amendGroceryOrderInput,
  groceryOrderMcpLines,
  groceryOrderOutput,
  ignoreGroceryOrderInput,
  type OrderContext,
  reconcileOrderLine,
  reconcileOrderLineInput,
  recordGroceryOrder,
  recordGroceryOrderInput,
  setGroceryOrderLineIgnored,
} from "./orders.ts";

function orderOperation<
  Input extends z.ZodType,
  Output extends z.ZodType = typeof groceryOrderOutput,
>(
  name: string,
  suffix: string,
  input: Input,
  run: (
    context: OrderContext,
    input: z.output<Input>,
    dependencies: Pick<OperationContext, "grocery"> & {
      grocy: NonNullable<OperationContext["config"]["grocy"]>;
      options: NonNullable<OperationContext["execution"]>;
    },
  ) => z.output<Output> | Promise<z.output<Output>>,
  callerClass: Operation["callerClass"] = "browser_and_agent",
  mcpInput?: z.ZodType,
  output?: Output,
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
    output: output ?? groceryOrderOutput,
    inputRejection: (error) =>
      error.issues.some(
        (issue) =>
          issue.code === "too_big" &&
          issue.origin === "array" &&
          issue.path[0] === "lines",
      )
        ? new OperationError(400, "grocery_order_too_large")
        : undefined,
    async handler(input, context) {
      const { clock, config, database } = context;
      if (!config.grocy) throw new OperationError(503, "pantry_disabled");
      const user_id = operationPerson(context).id;
      if (resolveGrocyOwner(database, config.grocy) !== user_id)
        throw new OperationError(403, "forbidden");
      const body = await run(
        {
          database,
          user_id,
          timezone: config.timezone,
          now: clock.now().toISOString(),
          enabled: context.groceryOrderIssuers,
          freezeEnabled: context.linkedFreeze,
        },
        input,
        {
          grocery: context.grocery,
          grocy: config.grocy,
          // HTTP dispatch omits execution options and its egress predicate.
          options: context.execution ?? {
            unsafeEgress: configuredEgressPredicate(config),
          },
        },
      );
      return { status: 200, body };
    },
  });
}

export const groceryOrderOperations = [
  orderOperation(
    "list_grocery_orders",
    "/list",
    z.strictObject({}),
    listGroceryOrders,
    "browser",
    undefined,
    orderIndexOutput,
  ),
  orderOperation(
    "reconcile_grocery_order_line",
    "/lines/reconcile",
    reconcileOrderLineInput,
    reconcileOrderLine,
    "browser",
  ),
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
  orderOperation(
    "stage_grocery_setup",
    "/lines/setup",
    stageInput,
    (context, input, dependencies) =>
      stageSetup({ ...context, ...dependencies }, input),
    "browser_and_agent",
    undefined,
    stageOutput,
  ),
  orderOperation(
    "attach_grocery_setup",
    "/lines/attach",
    attachInput,
    (context, input, dependencies) =>
      attachSetup({ ...context, ...dependencies }, input),
    "browser",
  ),
  orderOperation(
    "detach_grocery_setup",
    "/lines/detach",
    ignoreGroceryOrderInput,
    (context, input, dependencies) =>
      detachSetup({ ...context, ...dependencies }, input),
    "browser",
  ),
  orderOperation(
    "scan_grocery_order_line",
    "/lines/scan",
    scanInput,
    (context, input, dependencies) =>
      scanLine({ ...context, ...dependencies }, input),
    "browser",
  ),
  orderOperation(
    "list_grocery_order",
    "/read",
    listOrderInput,
    (context, input, dependencies) =>
      listGroceryOrder({ ...context, ...dependencies }, input),
    "browser_and_agent",
    undefined,
    listOrderOutput,
  ),
  orderOperation(
    "preview_grocery_order",
    "/preview",
    previewOrderInput,
    (context, input, dependencies) =>
      previewGroceryOrder({ ...context, ...dependencies }, input),
    "browser",
    undefined,
    previewOrderOutput,
  ),
  orderOperation(
    "confirm_grocery_order",
    "/confirm",
    confirmOrderInput,
    (context, input, dependencies) =>
      confirmGroceryOrder({ ...context, ...dependencies }, input),
    "browser",
    undefined,
    confirmOrderOutput,
  ),
  orderOperation(
    "read_reserved_grocery",
    "/reserved",
    listOrderInput,
    readReservedGrocery,
    "browser",
    undefined,
    reservedOrderOutput,
  ),
];
