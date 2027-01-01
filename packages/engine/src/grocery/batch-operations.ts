import { z } from "zod";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { confirmGroceryBatch } from "./batch-confirm.ts";
import { fieldsSchema, storedDraftSchema } from "./batch-draft.ts";
import {
  recoverBatchLine,
  recoveryDecision,
  recoveryOutput,
} from "./batch-recovery.ts";
import { runGroceryBatchLine } from "./batch-runner.ts";
import {
  endGroceryBatch,
  readGroceryBatch,
  reconcileGroceryLine,
  batchRevisionSchema as revision,
  upsertBatchLine,
} from "./batch-store.ts";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const line = z.number().int().min(1).max(40);
export const batchOutput = z.strictObject({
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
          draft: storedDraftSchema,
          lifecycle: z.enum(["unresolved", "ambiguous", "ready"]),
          blockers: z.array(z.string()),
          purchased_date: z.iso.date(),
          eligible: z.boolean(),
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
const recoveryInput = endInput.extend({ line, line_revision: revision });
const endOutput = z.strictObject({
  batch_id: id,
  state: z.enum(["discarded", "closed"]),
});
const path = "/api/pantry/groceries/batch";
export const browser = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser" as const,
  admin: false,
  bodyLimit: 8_192,
};

export function batchServices(context: OperationContext) {
  const config = context.config.grocy;
  if (!config) throw new OperationError(503, "pantry_disabled");
  if (!context.grocery) throw new OperationError(503, "pantry_unavailable");
  return {
    config,
    grocery: context.grocery,
    clock: context.clock,
    timezone: context.config.timezone,
    userId: operationPerson(context).id,
  };
}

export function batchResponse(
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
    name: "recover_grocery_batch_line",
    method: "POST",
    path: `${path}/recovery`,
    input: recoveryInput.extend({ decision: recoveryDecision }),
    output: batchOutput.extend({ recovery: recoveryOutput }),
    async handler(input, context) {
      const unsafeEgress = configuredEgressPredicate(context.config);
      const { snapshot, recovery } = await recoverBatchLine(context.database, {
        ...batchServices(context),
        batchId: input.batch_id,
        batchRevision: input.batch_revision,
        line: input.line,
        lineRevision: input.line_revision,
        decision: input.decision,
        options: context.execution ?? { unsafeEgress },
      });
      if (unsafeEgress(JSON.stringify(recovery)))
        throw new OperationError(503, "pantry_response_withheld");
      return {
        status: 200,
        body: { ...batchResponse(snapshot, unsafeEgress), recovery },
      };
    },
  }),
  defineOperation({
    ...browser,
    name: "run_grocery_batch_line",
    method: "POST",
    path: `${path}/run`,
    input: endInput.extend({ line }),
    output: batchOutput,
    async handler(input, context) {
      const unsafeEgress = configuredEgressPredicate(context.config);
      const snapshot = await runGroceryBatchLine(context.database, {
        ...batchServices(context),
        batchId: input.batch_id,
        batchRevision: input.batch_revision,
        line: input.line,
        options: context.execution ?? { unsafeEgress },
      });
      return { status: 200, body: batchResponse(snapshot, unsafeEgress) };
    },
  }),
  defineOperation({
    ...browser,
    name: "confirm_grocery_batch",
    method: "POST",
    path: `${path}/confirm`,
    input: endInput,
    output: batchOutput,
    async handler(input, context) {
      const snapshot = await confirmGroceryBatch(context.database, {
        ...batchServices(context),
        batchId: input.batch_id,
        batchRevision: input.batch_revision,
        options: context.execution ?? {
          unsafeEgress: configuredEgressPredicate(context.config),
        },
      });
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
    name: "reconcile_grocery_line",
    method: "POST",
    path: `${path}/reconcile`,
    input: endInput.extend({
      line,
      line_revision: revision,
      evidence: z.enum(["closure", "purchase_recorded"]),
    }),
    output: batchOutput,
    handler(input, context) {
      const services = batchServices(context);
      const snapshot = reconcileGroceryLine(context.database, {
        ...services,
        batchId: input.batch_id,
        batchRevision: input.batch_revision,
        line: input.line,
        lineRevision: input.line_revision,
        evidence: input.evidence,
        executeInFlight: () => services.grocery.executeInFlight(),
      });
      return {
        status: 200,
        body: batchResponse(
          snapshot,
          configuredEgressPredicate(context.config),
        ),
      };
    },
  }),
  ...(["draft", "remove"] as const).map((action) =>
    defineOperation({
      ...browser,
      name: action === "draft" ? "draft_grocery_batch" : "remove_grocery_line",
      method: "POST",
      path: `${path}/${action}`,
      input:
        action === "draft"
          ? draftInput
          : draftInput.omit({ fields: true }).extend({
              batch_id: id,
              batch_revision: revision,
              line,
              line_revision: revision,
            }),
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
          fields: "fields" in input ? input.fields : {},
          remove: action === "remove",
          unsafeText,
        });
        return { status: 200, body: batchResponse(snapshot, unsafeText) };
      },
    }),
  ),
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
