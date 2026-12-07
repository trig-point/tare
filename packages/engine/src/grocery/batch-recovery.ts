import type { Database } from "better-sqlite3";
import { z } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { closeBatchLine } from "../queries/grocery/close-batch-line.ts";
import { holdBatchLine } from "../queries/grocery/hold-batch-line.ts";
import { readBatchLinePlans } from "../queries/grocery/read-batch-line-plans.ts";
import { retireBatchRequest } from "../queries/grocery/retire-batch-request.ts";
import { updateBatchHeader } from "../queries/grocery/update-batch-header.ts";
import { readVersionedBatch } from "./batch-confirm.ts";
import {
  acquireGroceryBatchLease,
  releaseGroceryBatchLease,
} from "./batch-lease.ts";
import {
  type batchRevisionSchema,
  readGroceryBatch,
  redraftRecoveredLine,
} from "./batch-store.ts";
import {
  abandonGrocery,
  currentNonce,
  groceryRequestIsCurrent,
  readGrocery,
} from "./store.ts";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const decision = { mutation_id: z.uuid() };
const adoption = { ...decision, action: z.literal("adopt"), number: id };
export const recoveryDecision = z.union([
  z.strictObject({ action: z.enum(["candidates", "retry_binding"]) }),
  z.strictObject({ ...decision, action: z.enum(["abandon", "redraft"]) }),
  z.strictObject({ ...adoption, object_id: id }),
  z.strictObject({
    ...adoption,
    transaction_id: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
  }),
]);
export const recoveryOutput = z.strictObject({
  actions: z
    .array(
      z.enum(["candidates", "adopt", "retry_binding", "abandon", "redraft"]),
    )
    .optional(),
  step: z.strictObject({ number: id, kind: z.string() }).nullable().optional(),
  candidates: z
    .strictObject({
      object_ids: z.array(id),
      transaction_ids: z.array(z.string()),
      complete: z.boolean(),
    })
    .nullable()
    .optional(),
  stopped: z.string().optional(),
  outcome: z
    .enum([
      "adopted",
      "held",
      "cancelled",
      "purchased_unbound",
      "finished",
      "redrafted",
    ])
    .optional(),
});

type Recovery = z.output<typeof recoveryOutput>;
type Input = Parameters<typeof readVersionedBatch>[1] & {
  clock: { now(): Date };
  line: number;
  lineRevision: typeof batchRevisionSchema._output;
  decision: z.output<typeof recoveryDecision>;
  options: OperationOptions & { unsafeEgress(text: string): boolean };
};
const locked = () => new OperationError(409, "grocery_line_locked");
const busy = () => new OperationError(409, "grocery_batch_busy");

function checkedLine(database: Database, input: Input) {
  const batch = readVersionedBatch(database, input);
  const line = batch.lines.find(({ number }) => number === input.line);
  if (!line || line.revision !== input.lineRevision)
    throw new OperationError(409, "grocery_batch_changed");
  const key = {
    batch_id: batch.id,
    user_id: input.userId,
    number: line.number,
  };
  const target = readBatchLinePlans(database, key).find(
    ({ number }) => number === line.number,
  );
  const request = target?.mutation_id
    ? readGrocery(database, input.userId, target.mutation_id)
    : null;
  const stock = request?.steps.find(({ kind }) => kind === "stock_add");
  const purchased = stock?.state === "confirmed" || stock?.state === "adopted";
  const uncertain = request?.steps.find(({ state }) => state === "uncertain");
  const noPurchase =
    stock?.state === "rejected"
      ? "rejected"
      : stock?.state === "pending" &&
          (stock.stock_log_max === null || stock.reason !== null)
        ? stock.stock_log_max === null
          ? "unclaimed"
          : "not_sent"
        : null;
  const actions: NonNullable<Recovery["actions"]> = [];
  if (
    line.state === "executing" &&
    request &&
    groceryRequestIsCurrent(database, request.request, currentNonce(database))
  ) {
    if (
      request.request.state === "open" &&
      uncertain &&
      (uncertain.kind !== "stock_add" || uncertain.stock_log_max !== null)
    )
      actions.push("candidates", "adopt");
    if (request.request.state === "binding_pending" && purchased)
      actions.push("retry_binding");
  }
  if (
    (line.state === "executing" || line.restore_hold) &&
    !request?.steps.some(({ state }) => state === "sending") &&
    !(stock?.state === "uncertain" && line.restore_hold)
  ) {
    actions.push("abandon");
    if (batch.connection === "current" && !line.restore_hold && noPurchase)
      actions.push("redraft");
  }
  const step =
    uncertain && actions.includes("adopt")
      ? { number: uncertain.number, kind: uncertain.kind }
      : null;
  return { key, request, stock, purchased, actions, noPurchase, step };
}

export async function recoverBatchLine(database: Database, input: Input) {
  const before = checkedLine(database, input);
  const { decision, grocery, clock } = input;
  const finish = (recovery: Recovery) => ({
    snapshot: readGroceryBatch(database, input),
    recovery,
  });
  if (decision.action === "candidates") {
    const { actions, step, request, purchased } = before;
    if (request && step) {
      const candidates = await grocery.batchCandidates(
        input.userId,
        request,
        step.number,
        input.options,
      );
      checkedLine(database, input);
      return finish({ actions, step, candidates });
    }
    const outcome =
      purchased && request?.request.state === "abandoned"
        ? "purchased_unbound"
        : undefined;
    return finish({ actions, step, candidates: null, outcome });
  }

  if (!before.actions.includes(decision.action)) throw locked();
  const verify = async () => {
    if (decision.action !== "adopt") return null;
    if (!before.request || before.step?.number !== decision.number)
      throw locked();
    return grocery.verifyBatchProof(
      input.userId,
      before.request,
      decision,
      input.options,
    );
  };
  const proof = await verify();
  if (grocery.executeInFlight()) throw busy();
  const fence = acquireGroceryBatchLease(
    database,
    input.userId,
    input.batchId,
    clock.now().getTime(),
  );
  if (!fence) throw busy();
  try {
    const recovery = writeTransaction(database, (scope): Recovery => {
      const { key, request, stock, purchased, actions, noPurchase } =
        checkedLine(scopeDatabase(scope), input);
      if (!actions.includes(decision.action)) throw locked();
      const mutationId = request?.request.mutation_id;
      const update = (result: Recovery) => {
        updateBatchHeader(database, { state: "active" }, key);
        return result;
      };
      if (decision.action === "adopt") {
        if (!request || !proof) throw locked();
        grocery.adoptBatchProof(scope, {
          ownerId: input.userId,
          userId: input.userId,
          mutationId: decision.mutation_id,
          requestId: request.request.id,
          number: decision.number,
          fence,
          restoreNonce: currentNonce(database),
          proof,
        });
        if ("object_id" in proof) return update({ outcome: "adopted" });
      }
      if (decision.action === "abandon" && stock?.state === "uncertain") {
        if (!holdBatchLine(database, key).changes) throw locked();
        return update({ outcome: "held" });
      }
      if (decision.action === "abandon" || decision.action === "redraft") {
        if (request && request.request.state !== "completed")
          abandonGrocery(
            database,
            {
              ownerId: input.userId,
              userId: input.userId,
              mutationId: decision.mutation_id,
              requestId: request.request.id,
              fence,
            },
            clock,
            scope,
          );
        if (decision.action === "redraft") {
          if (!request || !noPurchase) throw locked();
          redraftRecoveredLine(
            database,
            key,
            request,
            noPurchase,
            input,
            input.options.unsafeEgress,
          );
          if (!retireBatchRequest(database, key).changes) throw locked();
          return update({ outcome: "redrafted" });
        }
      } else {
        if (!mutationId) throw locked();
        const stopped = grocery.bindBatchPurchase(scope, mutationId, fence);
        if (stopped) {
          if (decision.action === "retry_binding")
            throw new OperationError(409, stopped);
          return update({ outcome: "adopted", stopped });
        }
      }
      const state = purchased || proof ? "finished" : "cancelled";
      const values = { state, settle: 1 };
      if (!closeBatchLine(database, values, { ...values, ...key }).changes)
        throw locked();
      const unbound =
        decision.action === "abandon" &&
        purchased &&
        request?.request.state !== "completed";
      return update({ outcome: unbound ? "purchased_unbound" : state });
    });
    return finish(recovery);
  } finally {
    releaseGroceryBatchLease(database, fence);
  }
}
