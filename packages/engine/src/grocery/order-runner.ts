import type { Database } from "better-sqlite3";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { grocyFailureReasons } from "../grocy/client.ts";
import { OperationError } from "../operations/registry.ts";
import { closeReservedRequest } from "../queries/grocery/close-reserved-request.ts";
import { holdPlanLines } from "../queries/grocery/hold-plan-lines.ts";
import { listRecoverablePlans } from "../queries/grocery/list-recoverable-plans.ts";
import { listRunnablePlans } from "../queries/grocery/list-runnable-plans.ts";
import { parkPlanLines } from "../queries/grocery/park-plan-lines.ts";
import { readFreezePlan } from "../queries/grocery/read-freeze-plan.ts";
import { readFreezePlanLines } from "../queries/grocery/read-freeze-plan-lines.ts";
import { releaseInactiveFreeze } from "../queries/grocery/release-inactive-freeze.ts";
import { reopenLineAttachment } from "../queries/grocery/reopen-line-attachment.ts";
import { reopenPlanLines } from "../queries/grocery/reopen-plan-lines.ts";
import type { GroceryRunStop, GroceryService } from "./flow.ts";
import type { groceryPlan } from "./proposal.ts";
import { currentNonce, readGrocery, unclaimed } from "./store.ts";

export function frozenPlanLive(database: Database, runnerId: string) {
  const key = { runner_id: runnerId };
  const [plan] = readFreezePlan(database, key);
  const lines = readFreezePlanLines(database, key);
  return plan?.state === "frozen" &&
    lines.length > 0 &&
    lines.every(
      (line) => line.state === "frozen" && line.revision === line.line_revision,
    )
    ? plan
    : null;
}

export function releaseFrozenPlan(
  database: Database,
  runnerId: string,
  now: string,
) {
  return writeTransaction(database, (scope) =>
    releasePlanInTransaction(scope, runnerId, now),
  );
}

function releasePlanInTransaction(
  scope: WriteScope,
  runnerId: string,
  now: string,
) {
  const database = scopeDatabase(scope);
  const key = { runner_id: runnerId };
  const [plan] = readFreezePlan(database, key);
  if (plan?.state !== "frozen" || plan.restore_nonce !== currentNonce(database))
    return false;
  const lines = readFreezePlanLines(database, key);
  const state = lines[0]?.state;
  if (
    !lines.length ||
    !lines.every(
      (line) =>
        (state === "frozen" || state === "needs_attention") &&
        line.state === state &&
        line.revision === line.line_revision,
    )
  )
    return false;
  const found = readGrocery(database, plan.user_id, runnerId);
  if (
    found &&
    !closeReservedRequest(
      database,
      { now },
      {
        id: found.request.id,
        nonce: plan.restore_nonce,
      },
    ).length
  )
    return false;
  if (reopenPlanLines(database, { now }, key).length !== lines.length)
    throw new OperationError(409, "grocery_order_changed");
  const settledObject = (kind: string) =>
    found?.steps.find(
      (step) =>
        step.kind === kind &&
        (step.state === "confirmed" || step.state === "adopted"),
    )?.object_id ?? null;
  const food = found
    ? (JSON.parse(found.request.plan) as { food: { create?: unknown } }).food
    : undefined;
  const ids = {
    unit_id: settledObject("unit"),
    location_id: settledObject("location"),
    product_id: settledObject("product"),
    food_id: found && food?.create ? found.request.food_id : null,
  };
  for (const line of lines)
    reopenLineAttachment(
      database,
      { ...ids, reopened_revision: line.revision + 1 },
      {
        line_id: line.id,
        attached_revision: line.revision - 1,
        generation: plan.generation,
        restore_nonce: plan.restore_nonce,
      },
    );
  releaseInactiveFreeze(database, { id: plan.freeze_id });
  return true;
}

export function recoverFrozenPlans(
  scope: WriteScope,
  now: string,
  reset = false,
) {
  const database = scopeDatabase(scope);
  for (const { runner_id } of listRecoverablePlans(database)) {
    const [plan] = readFreezePlan(database, { runner_id });
    if (!plan) throw new Error("Grocery freeze plan missing");
    const found = readGrocery(database, plan.user_id, runner_id);
    if (!found || unclaimed(found)) {
      releasePlanInTransaction(scope, runner_id, now);
    } else if (
      reset &&
      found.steps.some(
        (step) =>
          step.kind === "stock_add" &&
          step.state !== "pending" &&
          step.state !== "abandoned",
      )
    ) {
      holdPlanLines(database, { now }, { runner_id });
      releaseInactiveFreeze(database, { id: plan.freeze_id });
    }
  }
}

type Outcome = "settled" | "park" | "release" | "needs_attention";
const outcomes: Record<GroceryRunStop, Outcome> &
  Record<string, Outcome | undefined> = {
  disabled: "park",
  not_owner: "needs_attention",
  invalid_input: "needs_attention",
  unauthorized: "park",
  not_found: "needs_attention",
  http: "park",
  invalid_response: "park",
  transport: "park",
  timeout: "park",
  too_large: "park",
  unsupported_version: "park",
  response_withheld: "park",
  uncertain: "needs_attention",
  pantry_stopping: "park",
  pantry_read_failed: "park",
  pantry_unavailable: "park",
  pantry_disabled: "park",
  grocery_busy: "park",
  grocery_in_progress: "park",
  grocery_conflict: "needs_attention",
  invalid_request: "needs_attention",
  forbidden: "needs_attention",
  grocery_overlaps_unbounded: "park",
  grocery_plan_changed: "release",
  grocery_product_changed: "release",
  grocery_step_not_claimable: "release",
  pantry_reset_required: "release",
  grocery_restored: "release",
  food_not_found: "release",
  grocery_claim_lost: "needs_attention",
};

const versionCodes = new Set(
  [...grocyFailureReasons, "response_withheld"].map(
    (reason) => `grocy_${reason}`,
  ),
);

function outcome(
  database: Database,
  userId: number,
  runnerId: string,
  code: string | null,
): Outcome {
  const found = readGrocery(database, userId, runnerId);
  if (
    found?.request.state === "binding_pending" ||
    found?.request.state === "completed"
  )
    return "settled";
  if (
    code === "grocery_claim_lost" ||
    found?.steps.some(
      ({ state }) => state === "uncertain" || state === "sending",
    )
  )
    return "needs_attention";
  const rejected = found?.steps.find(({ state }) => state === "rejected");
  if (rejected)
    return rejected.kind === "stock_add" ? "needs_attention" : "release";
  return code && versionCodes.has(code)
    ? "park"
    : ((code && Object.hasOwn(outcomes, code) ? outcomes[code] : undefined) ??
        "needs_attention");
}

export async function runFrozenPass(
  database: Database,
  userId: number,
  wait: () => Promise<boolean>,
  execute: GroceryService["executeReserved"],
  parse: typeof groceryPlan.safeParse,
  now: () => string,
) {
  for (const { runner_id, plan } of listRunnablePlans(database, {
    user_id: userId,
  })) {
    if (!(await wait())) return;
    let code: string | null;
    try {
      const parsed = parse(JSON.parse(plan));
      code = parsed.success
        ? ((
            await execute(userId, { mutation_id: runner_id, plan: parsed.data })
          ).request?.stopped ?? null)
        : "invalid_input";
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      code = error.code;
    }
    const result = outcome(database, userId, runner_id, code);
    if (result === "park" || result === "settled") continue;
    if (result === "release") {
      try {
        if (releaseFrozenPlan(database, runner_id, now())) continue;
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
      }
    }
    writeTransaction(database, () => {
      if (frozenPlanLive(database, runner_id))
        parkPlanLines(database, { now: now() }, { runner_id });
    });
  }
}
