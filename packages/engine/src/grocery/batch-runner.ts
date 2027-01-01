import type { Database } from "better-sqlite3";
import { z } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { type GrocyFailure, grocyFailureReasons } from "../grocy/client.ts";
import { OperationError } from "../operations/registry.ts";
import { closeBatchLine } from "../queries/grocery/close-batch-line.ts";
import { readBatchLinePlans } from "../queries/grocery/read-batch-line-plans.ts";
import { startBatchLine } from "../queries/grocery/start-batch-line.ts";
import { updateBatchHeader } from "../queries/grocery/update-batch-header.ts";
import { groceryBarcode } from "./barcode.ts";
import { batchBindingToken } from "./batch-binding.ts";
import { readVersionedBatch } from "./batch-confirm.ts";
import {
  acquireGroceryBatchLease,
  assertGroceryRequestAccess,
  leaseMilliseconds,
  releaseGroceryBatchLease,
  renewGroceryBatchLease,
} from "./batch-lease.ts";
import { closeBatch, readGroceryBatch } from "./batch-store.ts";
import { canonical, type GroceryRunStop } from "./flow.ts";
import { groceryPlan, normalizedGroceryName as normalize } from "./proposal.ts";
import {
  type GroceryStepState,
  groceryBinding,
  readGrocery,
  unclaimed,
} from "./store.ts";

type Plan = z.output<typeof groceryPlan>;
type Input = Parameters<typeof readVersionedBatch>[1] & {
  line: number;
  clock: { now(): Date };
};
type Recorded = NonNullable<ReturnType<typeof readGrocery>>;
type Completed = {
  number: number;
  confirmed_plan: string | null;
  recorded: Recorded;
};

const locked = () => new OperationError(409, "grocery_line_locked");
const busy = () => new OperationError(409, "grocery_batch_busy");
const changed = () => new OperationError(409, "grocery_plan_changed");

type VendorStop = GrocyFailure["reason"] | "response_withheld";
const vendorStops = new Set<string>([
  ...grocyFailureReasons,
  "response_withheld",
]);
const stopStates = {
  pantry_stopping: "executing",
  pantry_read_failed: "executing",
  pantry_disabled: "executing",
  pantry_reset_required: "executing",
  grocery_busy: "executing",
  grocery_in_progress: "executing",
  grocery_conflict: "executing",
  grocery_plan_changed: "executing",
  grocery_product_changed: "executing",
  grocery_step_not_claimable: "executing",
  grocery_claim_lost: "executing",
  grocery_batch_reserved: "executing",
  grocery_connection_changed: "executing",
  grocery_restored: "executing",
  grocery_reserved: "executing",
  grocery_not_found: "executing",
  decision_conflict: "executing",
  grocery_not_binding: "executing",
  grocery_product_mismatch: "executing",
  grocery_food_changed: "executing",
  grocery_binding_changed: "executing",
  grocery_overlaps_unbounded: "executing",
  forbidden: "executing",
  food_not_found: "executing",
  invalid_request: "executing",
  uncertain: "executing",
} satisfies Record<Exclude<GroceryRunStop, VendorStop>, "executing"> &
  Record<string, "executing">;

const recordedStops = new Map(Object.entries(stopStates));

function stopState(code: string) {
  if (
    vendorStops.has(code) ||
    (code.startsWith("grocy_") && vendorStops.has(code.slice(6)))
  )
    return "executing";
  return recordedStops.get(code);
}
const stepStates = {
  pending: "executing",
  sending: "executing",
  rejected: "executing",
  uncertain: "executing",
  abandoned: "executing",
  confirmed: "finished",
  adopted: "finished",
} as const satisfies Record<GroceryStepState, "executing" | "finished">;

function batchLineOutcome(stopped: string | null, request?: Recorded | null) {
  if (stopped !== null) {
    const state = stopState(stopped);
    return {
      state: state ?? "executing",
      stop: state ? stopped : "unknown_stop",
    } as const;
  }
  const stock = request?.steps.find(({ kind }) => kind === "stock_add");
  return {
    state:
      request?.request.state === "completed" && stock
        ? stepStates[stock.state as keyof typeof stepStates]
        : "executing",
    stop: null,
  } as const;
}

function parsed(text: string | null) {
  const plan = groceryPlan.safeParse(text && JSON.parse(text));
  if (!plan.success) throw changed();
  return plan.data;
}

function substitute(
  database: Database,
  confirmed: Plan,
  predecessors: Completed[],
  completed: Completed[],
) {
  const plan = { ...confirmed };
  const substitutions: {
    field: keyof Plan;
    from: unknown;
    to: unknown;
    predecessor_line: number;
  }[] = [];
  for (const { number, confirmed_plan, recorded } of predecessors) {
    const frozen = parsed(confirmed_plan);
    const previous = parsed(recorded.request.plan);
    const result = (kind: string) =>
      recorded.steps.find(
        (step) =>
          step.kind === kind &&
          (step.state === "confirmed" || step.state === "adopted"),
      );
    const replace = <Field extends keyof Plan>(
      field: Field,
      value: Plan[Field],
      predecessorLine = number,
    ) => {
      substitutions.push({
        field,
        from: plan[field],
        to: value,
        predecessor_line: predecessorLine,
      });
      plan[field] = value;
    };
    for (const field of ["unit", "location", "product"] as const) {
      const original = confirmed[field];
      const earlier = frozen[field];
      if (
        !("create" in original && "create" in earlier) ||
        normalize(original.create.name) !== normalize(earlier.create.name)
      )
        continue;
      if (
        "name_plural" in original.create &&
        "name_plural" in earlier.create &&
        normalize(original.create.name_plural) !==
          normalize(earlier.create.name_plural)
      )
        throw changed();
      const used = previous[field];
      const id = "id" in used ? used.id : result(field)?.object_id;
      if (!id || ("id" in plan[field] && plan[field].id !== id))
        throw changed();
      if ("create" in plan[field]) replace(field, { id });
    }
    if (
      plan.barcode &&
      frozen.barcode &&
      groceryBarcode(plan.barcode.code, plan.barcode.format).identity ===
        groceryBarcode(frozen.barcode.code, frozen.barcode.format).identity
    ) {
      if (plan.barcode.amount !== frozen.barcode.amount) throw changed();
      if (result("barcode") || !previous.barcode) replace("barcode", null);
    }
    const stock = result("stock_add");
    if (
      !("id" in plan.product) ||
      plan.product.id !== stock?.product_id ||
      JSON.stringify(confirmed.food) !== JSON.stringify(frozen.food)
    )
      continue;
    const { food_id, food_fingerprint } = recorded.request;
    const latest = completed.findLast(
      ({ recorded }) => recorded.request.food_id === food_id,
    );
    const binding = groceryBinding(database, recorded.request);
    if (
      !latest ||
      !binding ||
      binding.change_token !==
        batchBindingToken(latest.recorded.request.mutation_id) ||
      parsed(latest.recorded.request.plan).quantity_per_serving !==
        confirmed.quantity_per_serving ||
      binding.status !== "valid" ||
      binding.product_id !== plan.product.id ||
      binding.stock_unit_id !==
        ("id" in plan.unit ? plan.unit.id : undefined) ||
      (confirmed.food_seen !== null && confirmed.food_seen !== food_fingerprint)
    )
      throw changed();
    if ("create" in plan.food) {
      replace("food", { food_id }, latest.number);
      replace("food_seen", food_fingerprint);
    }
    replace(
      "binding_seen",
      {
        change_token: binding.change_token,
        status: binding.status,
      },
      latest.number,
    );
  }
  return { plan, substitutions: JSON.stringify(substitutions) };
}

function resumeAfterAdoption({ request, steps }: Recorded) {
  const next = steps.findIndex(({ state }) => state === "pending");
  return (
    request.state === "open" &&
    next > 0 &&
    steps.some(({ state }) => state === "adopted") &&
    steps.every(({ state, reason }, index) =>
      index < next
        ? state === "confirmed" || state === "adopted"
        : state === "pending" && reason === null,
    )
  );
}

export async function runGroceryBatchLine(database: Database, input: Input) {
  readVersionedBatch(database, input);
  const now = () => input.clock.now().getTime();
  if (input.grocery.executeInFlight()) throw busy();
  const fence = acquireGroceryBatchLease(
    database,
    input.userId,
    input.batchId,
    now(),
  );
  if (!fence) throw busy();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    const access = (reader: Database, mutationId: string) =>
      assertGroceryRequestAccess(
        reader,
        input.userId,
        mutationId,
        fence,
        now(),
      );
    const prepared = writeTransaction(database, (scope) => {
      const reader = scopeDatabase(scope);
      const batch = readVersionedBatch(reader, input);
      const line = batch.lines.find(({ number }) => number === input.line);
      if (
        batch.connection !== "current" ||
        !line ||
        line.restore_hold ||
        (line.state !== "ready" && line.state !== "executing")
      )
        throw locked();
      const rows = readBatchLinePlans(reader, fence);
      const target = rows.find(({ number }) => number === line.number);
      if (!target?.mutation_id) throw locked();
      const mutationId = target.mutation_id;
      const request = readGrocery(reader, input.userId, mutationId);
      if (
        line.state === "executing"
          ? request && !unclaimed(request) && !resumeAfterAdoption(request)
          : !!request
      )
        throw locked();
      const ids = z
        .array(z.number().int().positive().lt(line.number))
        .safeParse(JSON.parse(target.predecessors));
      if (!ids.success) throw changed();
      const completed = rows
        .flatMap((row) => {
          if (row.state !== "finished" || !row.mutation_id) return [];
          const recorded = readGrocery(reader, input.userId, row.mutation_id);
          return recorded &&
            batchLineOutcome(null, recorded).state === "finished"
            ? [{ ...row, recorded }]
            : [];
        })
        .sort(
          (left, right) => left.recorded.request.id - right.recorded.request.id,
        );
      const predecessors = ids.data.map((number) => {
        const recorded = completed.find((row) => row.number === number);
        if (!recorded) throw new OperationError(409, "grocery_line_waiting");
        return recorded;
      });
      const confirmed = parsed(target.confirmed_plan);
      const { plan, substitutions } = substitute(
        reader,
        confirmed,
        predecessors,
        completed,
      );
      const text = canonical(plan);
      if (
        line.state === "ready"
          ? target.plan !== canonical(confirmed)
          : request && target.plan !== text
      )
        throw changed();
      const barcode = groceryPlan.shape.barcode.parse(
        line.draft.barcode
          ? {
              ...line.draft.barcode,
              format: line.draft.barcode_format ?? undefined,
            }
          : null,
      );
      const key = { ...fence, number: line.number };
      startBatchLine(reader, { plan: text, substitutions }, key);
      access(reader, mutationId);
      updateBatchHeader(reader, { state: "active" }, fence);
      return {
        mutation_id: mutationId,
        plan,
        batchIntent: { ...confirmed, barcode },
      };
    });
    heartbeat = setInterval(() => {
      try {
        if (renewGroceryBatchLease(database, fence, now())) return;
      } catch {
        // A transient database error can clear before the next tick.
        return;
      }
      clearInterval(heartbeat);
    }, leaseMilliseconds / 3);
    heartbeat.unref();
    const result = await input.grocery
      .execute(input.userId, prepared, input.options, fence)
      .catch((error: unknown) => {
        if (error instanceof OperationError && !stopState(error.code))
          throw new OperationError(409, "unknown_stop", {}, [error.code]);
        throw error;
      });
    const stopped = result.request?.stopped ?? null;
    writeTransaction(database, (scope) => {
      const reader = scopeDatabase(scope);
      access(reader, prepared.mutation_id);
      const request = readGrocery(reader, input.userId, prepared.mutation_id);
      const outcome = batchLineOutcome(stopped, request);
      if (outcome.stop)
        throw new OperationError(
          409,
          outcome.stop,
          {},
          outcome.stop === "unknown_stop" && stopped !== null
            ? [stopped]
            : undefined,
        );
      if (outcome.state !== "finished") throw locked();
      const values = { state: "finished", settle: 0 };
      if (
        !closeBatchLine(reader, values, {
          ...values,
          ...fence,
          number: input.line,
        }).changes
      )
        throw locked();
      const done = readBatchLinePlans(reader, fence).every(
        ({ state }) => state === "finished" || state === "cancelled",
      );
      if (done) closeBatch(reader, fence);
      else updateBatchHeader(reader, { state: "active" }, fence);
    });
    return readGroceryBatch(database, input);
  } finally {
    clearInterval(heartbeat);
    releaseGroceryBatchLease(database, fence);
  }
}
