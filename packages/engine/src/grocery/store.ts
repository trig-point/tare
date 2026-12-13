import { createHash, randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { insertOwnedFood, type OwnedFoodValues } from "../foods/create.ts";
import type { GrocyResult } from "../grocy/client.ts";
import type { PurchaseReceipt } from "../grocy/grocery.ts";
import { nutrientKeys } from "../logging/schemas.ts";
import { OperationError } from "../operations/registry.ts";
import { isContainerFood } from "../prep/container-food.ts";
import { abandonRequest } from "../queries/grocery/abandon-request.ts";
import { abandonSteps } from "../queries/grocery/abandon-steps.ts";
import { adoptStep } from "../queries/grocery/adopt-step.ts";
import { bumpRestoredBatches } from "../queries/grocery/bump-restored-batches.ts";
import { claimStep } from "../queries/grocery/claim-step.ts";
import { closeRestoredOrderRequests } from "../queries/grocery/close-restored-order-requests.ts";
import { countFrozenUnrequested } from "../queries/grocery/count-frozen-unrequested.ts";
import { countOpen } from "../queries/grocery/count-open.ts";
import { finalizeStep } from "../queries/grocery/finalize-step.ts";
import { holdPlanLines } from "../queries/grocery/hold-plan-lines.ts";
import { holdRestoredBatchLines } from "../queries/grocery/hold-restored-batch-lines.ts";
import { holdRestoredOrderLines } from "../queries/grocery/hold-restored-order-lines.ts";
import { insertBindingAbsent } from "../queries/grocery/insert-binding-absent.ts";
import { insertDecision } from "../queries/grocery/insert-decision.ts";
import { insertRequest } from "../queries/grocery/insert-request.ts";
import { insertStep } from "../queries/grocery/insert-step.ts";
import { listOpen } from "../queries/grocery/list-open.ts";
import { listOpenPublic } from "../queries/grocery/list-open-public.ts";
import { listSteps } from "../queries/grocery/list-steps.ts";
import { readBindingToken } from "../queries/grocery/read-binding-token.ts";
import { readDecision } from "../queries/grocery/read-decision.ts";
import { readFreezePlan } from "../queries/grocery/read-freeze-plan.ts";
import { readNonce } from "../queries/grocery/read-nonce.ts";
import { readRequest } from "../queries/grocery/read-request.ts";
import { readRequestById } from "../queries/grocery/read-request-by-id.ts";
import { recoverSteps } from "../queries/grocery/recover-steps.ts";
import { releaseInactiveFreeze } from "../queries/grocery/release-inactive-freeze.ts";
import { releaseRestoredFreezes } from "../queries/grocery/release-restored-freezes.ts";
import { replaceBinding } from "../queries/grocery/replace-binding.ts";
import { reserveTransaction } from "../queries/grocery/reserve-transaction.ts";
import { rotateNonce } from "../queries/grocery/rotate-nonce.ts";
import { setRequestState } from "../queries/grocery/set-request-state.ts";
import { settleFrozenLines } from "../queries/grocery/settle-frozen-lines.ts";
import { stampRestoreTime } from "../queries/grocery/stamp-restore-time.ts";
import { stockSettledLines } from "../queries/grocery/stock-settled-lines.ts";
import { clearOrderPreviews } from "../queries/pantry/clear-order-previews.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectFood } from "../queries/select-food.ts";
import { batchBindingToken } from "./batch-binding.ts";
import {
  assertGroceryRequestAccess,
  type BatchFence,
  renewGroceryBatchLease,
} from "./batch-lease.ts";
import { frozenPlanLive, recoverFrozenPlans } from "./order-runner.ts";
import { isRunnerId } from "./reserved-ids.ts";

type Clock = { now(): Date };
export const stepOrder = [
  "unit",
  "location",
  "product",
  "barcode",
  "stock_add",
] as const;
export type StepKind = (typeof stepOrder)[number];
export type GroceryStepState =
  | "pending"
  | "sending"
  | "confirmed"
  | "rejected"
  | "uncertain"
  | "adopted"
  | "abandoned";
export type GroceryRequest = NonNullable<ReturnType<typeof readRequestById>>;
export type StepClaim = {
  request_id: number;
  number: number;
  kind: StepKind;
  claim_token: string;
  stock_marker: string | null;
};
export type StepResult =
  | GrocyResult<number>
  | GrocyResult<PurchaseReceipt>
  | undefined;

const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Serving basis and nutrients; a reused food must still match this before binding. */
export function foodFingerprint(
  food: { serving_size: number | null; serving_unit: string | null } & Record<
    (typeof nutrientKeys)[number],
    number | null
  >,
) {
  return sha256([
    food.serving_size,
    food.serving_unit,
    ...nutrientKeys.map((key) => food[key]),
  ]);
}

export function currentRestore(database: Database) {
  const row = readNonce(database);
  if (!row) throw new Error("Grocery restore nonce missing");
  return row;
}

export function currentNonce(database: Database) {
  return currentRestore(database).nonce;
}

export function readGrocery(
  database: Database,
  userId: number,
  mutationId: string,
) {
  const request = readRequest(database, {
    user_id: userId,
    mutation_id: mutationId.toLowerCase(),
  });
  return request
    ? { request, steps: listSteps(database, { request_id: request.id }) }
    : null;
}

export function unclaimed(
  request: NonNullable<ReturnType<typeof readGrocery>>,
) {
  return (
    request.request.state === "open" &&
    request.steps.length > 0 &&
    request.steps.every(
      ({ state, reason }) => state === "pending" && reason === null,
    )
  );
}

/** Minimal blocker rows for the reset screen, including a previous owner's or generation's. */
export const openGroceries = (database: Database, limit = 50) =>
  listOpen(database, { limit });

export const openPublicGroceries = (database: Database, limit: number) =>
  listOpenPublic(database, { limit });

/** The request's original connection and generation are still live under this restore nonce. */
export function groceryRequestIsCurrent(
  database: Database,
  request: GroceryRequest,
  nonce: string,
) {
  const row = readConnection(database);
  return (
    !!row &&
    !row.reset_required &&
    request.generation === row.generation &&
    request.user_id === row.user_id &&
    request.url === row.url &&
    request.username === row.username &&
    nonce === currentNonce(database)
  );
}

/**
 * Stores the confirmed plan, its numbered steps and the new or reused food in the caller's
 * transaction. A known UUID replays only after its reservation is checked.
 */
export function insertGroceryRequest(
  scope: WriteScope,
  input: {
    ownerId: number | null;
    userId: number;
    mutationId: string;
    plan: string;
    fence?: BatchFence;
    generation?: number;
    restoreNonce: string;
    steps: readonly StepKind[];
    food: { food_id: number } | { values: OwnedFoodValues };
  },
  clock: Clock,
) {
  const database = scopeDatabase(scope);
  const mutationId = input.mutationId.toLowerCase();
  const reservation = assertGroceryRequestAccess(
    database,
    input.userId,
    mutationId,
    input.fence,
    clock.now().getTime(),
  );
  if (reservation && reservation.plan !== input.plan)
    throw new OperationError(409, "grocery_plan_changed");
  const planHash = createHash("sha256").update(input.plan).digest("hex");
  const prior = readGrocery(database, input.userId, mutationId);
  if (prior) {
    if (prior.request.plan_hash !== planHash)
      throw new OperationError(409, "grocery_conflict");
    return { ...prior, created: false };
  }
  if (input.ownerId === null) throw new OperationError(503, "pantry_disabled");
  if (input.userId !== input.ownerId)
    throw new OperationError(403, "forbidden");
  const row = readConnection(database);
  if (!row || row.reset_required || row.user_id !== input.ownerId)
    throw new OperationError(503, "pantry_reset_required");
  if (input.generation !== undefined && input.generation !== row.generation)
    throw new OperationError(409, "grocery_plan_changed");
  if (input.restoreNonce !== currentNonce(database))
    throw new OperationError(409, "grocery_restored");
  const ranks = input.steps.map((kind) => stepOrder.indexOf(kind));
  if (
    ranks.at(-1) !== stepOrder.indexOf("stock_add") ||
    ranks.some((rank, index) => rank <= (index ? (ranks[index - 1] ?? -1) : -1))
  )
    throw new OperationError(400, "invalid_request");
  const food =
    "food_id" in input.food
      ? selectFood(database, { user_id: input.userId, id: input.food.food_id })
      : insertOwnedFood(scope, input.userId, input.food.values);
  if (!food) throw new OperationError(404, "food_not_found");
  if (isContainerFood(database, input.userId, food.id))
    throw new OperationError(409, "container_food_not_bindable");
  const now = clock.now().toISOString();
  const request = insertRequest(database, {
    user_id: input.userId,
    mutation_id: mutationId,
    plan_hash: planHash,
    plan: input.plan,
    generation: row.generation,
    url: row.url,
    username: row.username,
    restore_nonce: input.restoreNonce,
    food_id: food.id,
    food_fingerprint: foodFingerprint(food),
    created_at: now,
  });
  if (!request) throw new Error("Grocery insert returned no row");
  // A backup taken during preflight needs the marker before the claim.
  input.steps.forEach((kind, index) => {
    insertStep(database, {
      request_id: request.id,
      number: index + 1,
      kind,
      stock_marker: kind === "stock_add" ? `tare-${randomUUID()}` : null,
      updated_at: now,
    });
  });
  return {
    request,
    steps: listSteps(database, { request_id: request.id }),
    created: true,
  };
}

export function claimGroceryStep(
  database: Database,
  step: { request_id: number; number: number },
  clock: Clock,
  add?: { product_id: number; stock_log_max: number },
  fence?: BatchFence,
): StepClaim | null {
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    const request = readRequestById(database, { id: step.request_id });
    if (!request) return null;
    const now = clock.now();
    assertGroceryRequestAccess(
      database,
      request.user_id,
      request.mutation_id,
      fence,
      now.getTime(),
    );
    if (!groceryRequestIsCurrent(database, request, request.restore_nonce))
      return null;
    if (
      !fence &&
      isRunnerId(request.mutation_id) &&
      !frozenPlanLive(database, request.mutation_id)
    )
      return null;
    if (fence && !renewGroceryBatchLease(database, fence, now.getTime()))
      return null;
    const [claimed] = claimStep(
      database,
      {
        claim_token: randomUUID(),
        product_id: add?.product_id ?? null,
        stock_log_max: add?.stock_log_max ?? null,
        now: now.toISOString(),
      },
      step,
    );
    if (!claimed) return null;
    if ((claimed.kind === "stock_add") !== (add !== undefined))
      throw new Error("Stock add claims need a proved stock_log maximum");
    return claimed as StepClaim;
  });
}

const outcome = (
  state: GroceryStepState,
  reason: string | null,
  receipt: { object_id?: number; transaction_id?: string } = {},
) => ({
  state,
  reason,
  object_id: receipt.object_id ?? null,
  transaction_id: receipt.transaction_id ?? null,
});

function settle(kind: StepKind, result: StepResult, linked: boolean) {
  if (result?.status === "confirmed") {
    const { value } = result;
    if (kind === "stock_add" && typeof value === "object")
      return outcome("confirmed", null, {
        transaction_id: value.transactionId,
      });
    if (kind !== "stock_add" && typeof value === "number")
      return outcome("confirmed", null, { object_id: value });
    return outcome("uncertain", "invalid_response");
  }
  const reason =
    result && "reason" in result ? result.reason : "response_withheld";
  if (result?.status === "not_sent")
    return outcome(linked ? "rejected" : "pending", reason);
  if (result?.status === "rejected") return outcome("rejected", reason);
  // Anything after the claim that is not a valid receipt may have written.
  return outcome("uncertain", reason);
}

class StaleClaim extends Error {}

/**
 * Records one send's result against its own claim token; false when the claim no longer
 * holds. A confirmed add reserves its transaction id and leaves only the local binding.
 */
export function finalizeGroceryStep(
  database: Database,
  claim: StepClaim,
  result: StepResult,
  clock: Clock,
) {
  try {
    return writeTransaction(database, (scope) => {
      const database = scopeDatabase(scope);
      const now = clock.now().toISOString();
      const request = readRequestById(database, { id: claim.request_id });
      if (
        !request ||
        readConnection(database)?.generation !== request.generation
      )
        throw new StaleClaim();
      const linked =
        request !== null &&
        isRunnerId(request.mutation_id) &&
        readFreezePlan(database, { runner_id: request.mutation_id }).some(
          (plan) => plan.user_id === request.user_id,
        );
      const settled = settle(claim.kind, result, linked);
      const reserved =
        settled.transaction_id === null ||
        reserveTransaction(database, {
          transaction_id: settled.transaction_id,
          request_id: claim.request_id,
          step_number: claim.number,
        }) !== null;
      const [updated] = finalizeStep(
        database,
        {
          ...(reserved
            ? settled
            : outcome("uncertain", "transaction_reserved")),
          now,
        },
        { claim_token: claim.claim_token },
      );
      // Rolls back a reservation made for a claim that no longer holds.
      if (!updated) throw new StaleClaim();
      if (settled.transaction_id !== null && reserved) {
        const moved = setRequestState(
          database,
          { state: "binding_pending", now },
          { id: claim.request_id, expected_state: "open" },
        );
        if (moved.length && linked)
          settleFrozenLines(
            database,
            { now, next_state: "binding_pending" },
            { runner_id: request.mutation_id },
          );
      }
      return true;
    });
  } catch (caught) {
    if (caught instanceof StaleClaim) return false;
    throw caught;
  }
}

/**
 * Checks batch ownership, replays a recorded decision before any other state check, then
 * requires the configured owner and runs `act`. The hash covers fixed fields, so key order in the input never matters.
 */
function decide(
  database: Database,
  decision: {
    ownerId: number | null;
    userId: number;
    mutationId: string;
    requestId: number;
    stepNumber: number | null;
    kind: "adopt" | "abandon" | "bind";
    reserved?: boolean;
    fence?: BatchFence;
    fields: (string | number | null)[];
  },
  clock: Clock,
  act: (database: Database, request: GroceryRequest, now: string) => string,
  scope?: WriteScope,
) {
  const key = {
    user_id: decision.userId,
    mutation_id: decision.mutationId.toLowerCase(),
  };
  const decisionHash = sha256([
    decision.kind,
    decision.requestId,
    decision.stepNumber,
    ...decision.fields,
  ]);
  const apply = (scope: WriteScope) => {
    const database = scopeDatabase(scope);
    const request = readRequestById(database, { id: decision.requestId });
    const reservedDecision = isRunnerId(key.mutation_id);
    const reservedRequest = !!request && isRunnerId(request.mutation_id);
    if (
      decision.reserved
        ? !reservedRequest ||
          reservedDecision ||
          !readFreezePlan(database, { runner_id: request.mutation_id }).some(
            (plan) => plan.user_id === decision.userId,
          )
        : (reservedDecision &&
            (!reservedRequest || decision.kind !== "bind")) ||
          (reservedRequest && !reservedDecision && !decision.fence)
    )
      throw new OperationError(409, "grocery_reserved");
    if (request) {
      assertGroceryRequestAccess(
        database,
        request.user_id,
        request.mutation_id,
        decision.fence,
        clock.now().getTime(),
        decision.kind === "abandon" ? "abandon" : "reconcile",
      );
      if (decision.fence && decision.userId !== request.user_id)
        throw new OperationError(404, "grocery_not_found");
    }
    const prior = readDecision(database, key);
    if (prior) {
      if (prior.decision_hash !== decisionHash)
        throw new OperationError(409, "decision_conflict");
      return { state: prior.resulting_state, replayed: true };
    }
    if (decision.ownerId === null)
      throw new OperationError(503, "pantry_disabled");
    if (decision.userId !== decision.ownerId)
      throw new OperationError(403, "forbidden");
    if (!request) throw new OperationError(404, "grocery_not_found");
    const now = clock.now().toISOString();
    const state = act(database, request, now);
    insertDecision(database, {
      ...key,
      decision_hash: decisionHash,
      request_id: request.id,
      step_number: decision.stepNumber,
      decision: decision.kind,
      resulting_state: state,
      created_at: now,
    });
    return { state, replayed: false };
  };
  return scope ? apply(scope) : writeTransaction(database, apply);
}

/**
 * Accepts a caller-verified object id, or a purchase transaction and its product, for an
 * uncertain step of an open request. Needs the current restore nonce and the request's
 * original connection and generation.
 */
export function adoptGroceryStep(
  database: Database,
  input: {
    ownerId: number | null;
    userId: number;
    mutationId: string;
    requestId: number;
    fence?: BatchFence;
    reserved?: boolean;
    number: number;
    restoreNonce: string;
    proof:
      | { object_id: number }
      | { transaction_id: string; product_id: number };
  },
  clock: Clock,
  scope?: WriteScope,
) {
  // A mixed proof would adopt an object step yet reserve a purchase and close the request.
  if ("transaction_id" in input.proof && "object_id" in input.proof)
    throw new OperationError(400, "grocery_proof_ambiguous");
  const purchase = "transaction_id" in input.proof ? input.proof : null;
  const objectId = "object_id" in input.proof ? input.proof.object_id : null;
  return decide(
    database,
    {
      ...input,
      stepNumber: input.number,
      kind: "adopt",
      fields: [
        objectId,
        purchase?.transaction_id ?? null,
        purchase?.product_id ?? null,
      ],
    },
    clock,
    (database, request, now) => {
      if (request.user_id !== input.userId)
        throw new OperationError(403, "forbidden");
      if (!groceryRequestIsCurrent(database, request, input.restoreNonce))
        throw new OperationError(409, "grocery_connection_changed");
      if (request.state !== "open")
        throw new OperationError(409, "grocery_not_open");
      const proof = {
        object_id: objectId,
        transaction_id: purchase?.transaction_id ?? null,
        product_id: purchase?.product_id ?? null,
      };
      const [adopted] = adoptStep(
        database,
        { ...proof, now },
        { ...proof, request_id: request.id, number: input.number },
      );
      if (!adopted) throw new OperationError(409, "grocery_step_not_adoptable");
      if (!purchase) {
        if (input.reserved)
          settleFrozenLines(
            database,
            { now, next_state: "frozen" },
            { runner_id: request.mutation_id },
          );
        return request.state;
      }
      if (
        !reserveTransaction(database, {
          transaction_id: purchase.transaction_id,
          request_id: request.id,
          step_number: input.number,
        })
      )
        throw new OperationError(409, "grocery_transaction_reserved");
      setRequestState(
        database,
        { state: "binding_pending", now },
        { id: request.id, expected_state: "open" },
      );
      if (input.reserved)
        settleFrozenLines(
          database,
          { now, next_state: "binding_pending" },
          { runner_id: request.mutation_id },
        );
      return "binding_pending";
    },
    scope,
  );
}

/**
 * Stops local work with no external write; works while reset is required and on a previous
 * owner's request, but only for the configured owner and never while a step is sending.
 */
export function abandonGrocery(
  database: Database,
  input: {
    ownerId: number | null;
    userId: number;
    mutationId: string;
    requestId: number;
    fence?: BatchFence;
    reserved?: boolean;
  },
  clock: Clock,
  scope?: WriteScope,
) {
  return decide(
    database,
    {
      ...input,
      stepNumber: null,
      kind: "abandon",
      fields: [],
    },
    clock,
    (database, request, now) => {
      if (!abandonRequest(database, { now }, { id: request.id }).length)
        throw new OperationError(409, "grocery_not_abandonable");
      abandonSteps(database, { now }, { request_id: request.id });
      if (input.reserved) {
        const runner_id = request.mutation_id;
        holdPlanLines(database, { now }, { runner_id });
        const [plan] = readFreezePlan(database, { runner_id });
        if (plan) releaseInactiveFreeze(database, { id: plan.freeze_id });
      }
      return "abandoned";
    },
    scope,
  );
}

/**
 * Binds the request's food to its purchased product only if the binding is still what the
 * caller saw (absent, or the same token and status) and the food is unchanged.
 */
export function bindGrocery(
  database: Database,
  input: {
    ownerId: number | null;
    userId: number;
    mutationId: string;
    requestId: number;
    fence?: BatchFence;
    restoreNonce: string;
    expected: { change_token: string; status: string } | null;
    restoredPurchase?: { number: number; transactionId: string };
    binding: {
      product_id: number;
      stock_unit_id: number;
      quantity_per_serving: number;
    };
  },
  clock: Clock,
  scope?: WriteScope,
) {
  return decide(
    database,
    {
      ...input,
      reserved: input.restoredPurchase !== undefined,
      stepNumber: null,
      kind: "bind",
      fields: [
        input.expected?.change_token ?? null,
        input.expected?.status ?? null,
        input.binding.product_id,
        input.binding.stock_unit_id,
        input.binding.quantity_per_serving,
        ...(input.restoredPurchase
          ? [
              input.restoreNonce,
              input.restoredPurchase.number,
              input.restoredPurchase.transactionId,
            ]
          : []),
      ],
    },
    clock,
    (database, request, now) => {
      if (request.user_id !== input.userId)
        throw new OperationError(403, "forbidden");
      if (request.state !== "binding_pending")
        throw new OperationError(409, "grocery_not_binding");
      const restored =
        !input.fence &&
        isRunnerId(request.mutation_id) &&
        request.restore_nonce !== input.restoreNonce;
      if (
        !groceryRequestIsCurrent(database, request, input.restoreNonce) ||
        restored !== (input.restoredPurchase !== undefined)
      )
        throw new OperationError(409, "grocery_connection_changed");
      const added = listSteps(database, { request_id: request.id }).find(
        (step) => step.kind === "stock_add",
      );
      if (
        added?.product_id !== input.binding.product_id ||
        (input.restoredPurchase &&
          (added.state !== "confirmed" ||
            added.number !== input.restoredPurchase.number ||
            added.transaction_id !== input.restoredPurchase.transactionId))
      )
        throw new OperationError(409, "grocery_product_mismatch");
      const food = selectFood(database, {
        user_id: request.user_id,
        id: request.food_id,
      });
      if (!food || foodFingerprint(food) !== request.food_fingerprint)
        throw new OperationError(409, "grocery_food_changed");
      const key = {
        user_id: request.user_id,
        generation: request.generation,
        reference_id: request.food_id,
      };
      const values = {
        ...key,
        product_id: input.binding.product_id,
        stock_unit_id: input.binding.stock_unit_id,
        quantity_per_serving: input.binding.quantity_per_serving,
        change_token: input.fence
          ? batchBindingToken(request.mutation_id)
          : randomUUID(),
      };
      const saved = input.expected
        ? replaceBinding(database, values, {
            ...key,
            expected_token: input.expected.change_token,
            expected_status: input.expected.status,
          })[0]
        : insertBindingAbsent(database, values);
      if (!saved) throw new OperationError(409, "grocery_binding_changed");
      setRequestState(
        database,
        { state: "completed", now },
        { id: request.id, expected_state: "binding_pending" },
      );
      if (!input.fence && isRunnerId(request.mutation_id))
        stockSettledLines(
          database,
          { now },
          {
            runner_id: request.mutation_id,
            restored_purchase: Number(restored),
          },
        );
      return "completed";
    },
    scope,
  );
}

/** The binding a later bindGrocery call must still find, or null when it must stay absent. */
export const groceryBinding = (database: Database, request: GroceryRequest) =>
  readBindingToken(database, {
    user_id: request.user_id,
    generation: request.generation,
    reference_id: request.food_id,
  });

/** Startup, inside the transaction that consumes the backup marker and before its clear. */
export function recoverGroceries(scope: WriteScope, now: string) {
  const database = scopeDatabase(scope);
  recoverSteps(database, { now });
  if (!stampRestoreTime(database, { now }).changes) {
    recoverFrozenPlans(scope, now);
    return;
  }
  rotateNonce(database, { nonce: randomUUID().replaceAll("-", "") });
  holdRestoredBatchLines(database);
  bumpRestoredBatches(database);
  for (const { id } of closeRestoredOrderRequests(database, { now }))
    abandonSteps(database, { now }, { request_id: id });
  holdRestoredOrderLines(database, { now });
  releaseRestoredFreezes(database);
  clearOrderPreviews(database);
}

export const openGroceryCount = (database: Database) =>
  countOpen(database)?.open ?? 0;

export const openSlotCount = (database: Database) =>
  openGroceryCount(database) + (countFrozenUnrequested(database)?.open ?? 0);
