import { z } from "zod";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import {
  endGroceryBatch,
  fieldsSchema,
  readGroceryBatch,
  upsertBatchLine,
} from "./batch-store.ts";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().nonnegative();
const line = z.number().int().min(1).max(40);
const batchOutput = z.strictObject({
  batch: z
    .strictObject({
      id,
      revision,
      connection: z.enum(["current", "changed"]),
      withheld: z.boolean(),
      lines: z.array(
        z.strictObject({
          number: line,
          state: z.enum([
            "draft",
            "ready",
            "executing",
            "finished",
            "cancelled",
          ]),
          revision,
          draft: z.record(z.string(), z.unknown()),
          provenance: z.record(z.string(), z.string()),
          barcode_format: z.string().nullable(),
          restore_hold: z.number().int().min(0).max(1),
        }),
      ),
    })
    .nullable(),
});
const draftInput = z.strictObject({
  batch_id: id.nullable(),
  batch_revision: revision.nullable(),
  line: line.nullable(),
  line_revision: revision.nullable(),
  fields: fieldsSchema,
});
const endInput = z.strictObject({ batch_id: id, batch_revision: revision });
const endOutput = z.strictObject({
  batch_id: id,
  state: z.enum(["discarded", "closed"]),
});
const path = "/api/pantry/groceries/batch";
const browser = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser" as const,
  admin: false,
  bodyLimit: 8_192,
};

function batchServices(context: OperationContext) {
  const config = context.config.grocy;
  if (!config) throw new OperationError(503, "pantry_disabled");
  if (!context.grocery) throw new OperationError(503, "pantry_unavailable");
  return {
    config,
    grocery: context.grocery,
    userId: operationPerson(context).id,
  };
}

function batchResponse(
  { batch }: ReturnType<typeof readGroceryBatch>,
  unsafeText: ReturnType<typeof configuredEgressPredicate>,
) {
  const body = { batch: batch && { ...batch, withheld: false } };
  if (!unsafeText(JSON.stringify(body))) return body;
  if (!batch) throw new OperationError(503, "pantry_response_withheld");
  const { id, revision, connection } = batch;
  const withheld = {
    batch: { id, revision, connection, withheld: true, lines: [] },
  };
  if (unsafeText(JSON.stringify(withheld)))
    throw new OperationError(503, "pantry_response_withheld");
  return withheld;
}

export const groceryBatchOperations = [
  defineOperation({
    ...browser,
    name: "read_grocery_batch",
    method: "GET",
    path,
    input: z.strictObject({}),
    output: batchOutput,
    handler(_input, context) {
      const snapshot = readGroceryBatch(
        context.database,
        batchServices(context),
      );
      return {
        status: 200,
        body: batchResponse(
          snapshot,
          configuredEgressPredicate(context.config),
        ),
      };
    },
  }),
  defineOperation({
    ...browser,
    name: "draft_grocery_batch",
    method: "POST",
    path: `${path}/draft`,
    input: draftInput,
    output: batchOutput,
    handler(input, context) {
      const owner = batchServices(context);
      const unsafeText = configuredEgressPredicate(context.config);
      const snapshot = upsertBatchLine(context.database, {
        ...owner,
        batchId: input.batch_id,
        batchRevision: input.batch_revision,
        line: input.line,
        lineRevision: input.line_revision,
        writer: "browser",
        fields: input.fields,
        unsafeText,
      });
      return { status: 200, body: batchResponse(snapshot, unsafeText) };
    },
  }),
  ...(["discard", "cancel", "close"] as const).map((action) =>
    defineOperation({
      ...browser,
      name: `${action}_grocery_batch`,
      method: "POST",
      path: `${path}/${action}`,
      input: endInput,
      output: endOutput,
      handler(input, context) {
        const { config, grocery, userId } = batchServices(context);
        return {
          status: 200,
          body: endGroceryBatch(context.database, {
            config,
            userId,
            batchId: input.batch_id,
            batchRevision: input.batch_revision,
            action,
            executeInFlight: () => grocery.executeInFlight(),
            clock: context.clock,
          }),
        };
      },
    }),
  ),
];
