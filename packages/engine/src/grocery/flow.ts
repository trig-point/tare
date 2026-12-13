import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import {
  afterCommit,
  scopeDatabase,
  type WriteScope,
  writeTransaction,
} from "../db.ts";
import {
  checkOwnedFood,
  ownedFoodInput,
  ownedFoodValues,
} from "../foods/create.ts";
import type { GrocyFailure, GrocyResult } from "../grocy/client.ts";
import type { GrocyConfig } from "../grocy/config.ts";
import {
  type createGroceryClient,
  findable,
  groceryStockLogSchema,
  neverExpires,
  purchaseMatches,
} from "../grocy/grocery.ts";
import type { OperationOptions } from "../operations/registry.ts";
import { OperationError } from "../operations/registry.ts";
import { isContainerFood } from "../prep/container-food.ts";
import { listSteps } from "../queries/grocery/list-steps.ts";
import { readBindingToken } from "../queries/grocery/read-binding-token.ts";
import { readDecision } from "../queries/grocery/read-decision.ts";
import { readRequestById } from "../queries/grocery/read-request-by-id.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectFood } from "../queries/select-food.ts";
import { groceryBarcode } from "./barcode.ts";
import { assertGroceryRequestAccess, type BatchFence } from "./batch-lease.ts";
import { grocyRead, runGrocy } from "./grocy-reads.ts";
import { createGroceryMappingService } from "./mapping.ts";
import { frozenPlanLive, runFrozenPass } from "./order-runner.ts";
import { isRunnerId, refuseReserved, runnerId } from "./reserved-ids.ts";
import * as store from "./store.ts";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const amount = z.number().positive().finite();
// Names the Grocy client can look up and create; anything else would fail as a read error later.
const label = z.string().max(100).refine(findable);
const reuseOr = <Create extends z.ZodType>(create: Create) =>
  z.union([z.strictObject({ id }), z.strictObject({ create })]);
export const groceryInput = z.strictObject({
  food: z.union([
    z.strictObject({ food_id: id }),
    z.strictObject({ create: ownedFoodInput }),
  ]),
  unit: reuseOr(z.strictObject({ name: label, name_plural: label })),
  location: reuseOr(z.strictObject({ name: label })),
  product: reuseOr(z.strictObject({ name: label })),
  barcode: z
    .strictObject({
      code: z
        .string()
        .regex(/^[0-9A-Za-z]{1,48}$/)
        .refine(findable),
      amount,
    })
    .nullable(),
  amount,
  purchased_date: z.iso.date(),
  best_before_date: z.union([z.iso.date(), z.literal("never")]),
  quantity_per_serving: amount,
});
const bindingSeen = z
  .strictObject({ change_token: z.uuid(), status: z.string().max(40) })
  .nullable();
export const legacyGroceryPlan = groceryInput.extend({
  food_seen: z.string().length(64).nullable(),
  generation: id,
  restore_nonce: z.string().regex(/^[0-9a-f]{32}$/),
  binding_seen: bindingSeen,
  overlaps: z.array(z.uuid()).max(100),
});
export const groceryPlan = legacyGroceryPlan.extend({
  overlaps: z.array(z.union([z.uuid(), runnerId])).max(100),
  barcode: groceryInput.shape.barcode
    .unwrap()
    .extend({
      format: z.enum(["ean_13", "upc_a", "ean_8", "upc_e"]).optional(),
    })
    .nullable(),
});
type Input = z.output<typeof groceryInput>;
type Plan = z.output<typeof groceryPlan>;
type BatchIntent = Pick<Plan, "unit" | "location" | "product" | "barcode">;

export const normalizedGroceryName = (value: string) =>
  value.trim().replace(/\s+/g, " ").toLowerCase();

type ExpectedTargets = Pick<Input, "unit" | "location" | "product">;

type BatchTarget = BatchIntent["unit" | "location" | "product"];

function substitutedTargetChanged(
  expected: BatchTarget | undefined,
  input: BatchTarget,
  actual: { name: string; name_plural?: string | null } | null | undefined,
) {
  if (!expected || !("create" in expected) || !("id" in input) || !actual)
    return false;
  const same = (left: string, right: string | null | undefined) =>
    right != null &&
    normalizedGroceryName(left) === normalizedGroceryName(right);
  return (
    !same(expected.create.name, actual.name) ||
    ("name_plural" in expected.create &&
      !same(expected.create.name_plural, actual.name_plural))
  );
}

export const canonical = (plan: Plan) =>
  JSON.stringify(groceryPlan.parse(plan));
export const addOf = (plan: Plan, locationId: number) => ({
  amount: plan.amount,
  best_before_date:
    plan.best_before_date === "never"
      ? neverExpires.bestBeforeDate
      : plan.best_before_date,
  purchased_date: plan.purchased_date,
  location_id: locationId,
});
const issue = z.strictObject({ code: z.string(), id: id.nullable() });
const step = z.strictObject({
  number: id,
  kind: z.enum(store.stepOrder),
  state: z.string(),
  reason: z.string().nullable(),
  object_id: id.nullable(),
  transaction_id: z.string().nullable(),
});
const request = z.strictObject({
  mutation_id: z.string(),
  state: z.string(),
  food_id: id,
  generation: id,
  steps: z.array(step).max(5),
  stopped: z.string().nullable(),
  candidates: z
    .strictObject({
      transactions: z.array(z.string()).max(10),
      complete: z.boolean(),
    })
    .nullable(),
});
export const groceryProposal = z.strictObject({
  outcome: z.enum(["plan", "blocked"]),
  plan: groceryPlan.nullable(),
  steps: z.array(z.enum(store.stepOrder)),
  issues: z.array(issue),
  food: z.strictObject({
    name: z.string(),
    serving_size: z.number().nullable(),
    serving_unit: z.string().nullable(),
    kcal: z.number().nullable(),
  }),
});
const purchaseAdvice = groceryStockLogSchema.pick({
  id: true,
  product_id: true,
  transaction_id: true,
  amount: true,
  purchased_date: true,
});
const reservedRecovery = z.strictObject({
  abandon: z.boolean(),
  adopt: step
    .pick({ number: true, kind: true, transaction_id: true })
    .nullable(),
  purchases: z.array(purchaseAdvice),
});
export const groceryStatus = z.strictObject({
  request: request.nullable(),
  open: z.array(z.strictObject({ mutation_id: z.string(), state: z.string() })),
  restore_nonce: z.string(),
  recovery: reservedRecovery.optional(),
});

const created = (plan: Pick<Plan, "unit" | "location" | "product">) =>
  (["unit", "location", "product"] as const).filter(
    (kind) => "create" in plan[kind],
  );
/** Steps follow the plan alone, so a replayed plan always numbers them the same way. */
const planSteps = (plan: Input): store.StepKind[] => [
  ...created(plan),
  ...(plan.barcode ? (["barcode"] as const) : []),
  "stock_add",
];
export const touches = (
  plan: {
    food?: Plan["food"];
    unit?: Plan["unit"];
    location?: Plan["location"];
    product?: Plan["product"];
    barcode?: Plan["barcode"];
  },
  foodId?: number,
  productId?: number | null,
) => {
  const keys = [
    `food:${plan.food && "food_id" in plan.food ? plan.food.food_id : foodId}`,
    plan.product
      ? "id" in plan.product
        ? `product:${plan.product.id}`
        : `name:${plan.product.create.name}`
      : "",
    productId ? `product:${productId}` : "",
    ...(plan.barcode
      ? groceryBarcode(plan.barcode.code, plan.barcode.format).forms.map(
          (form) => `barcode:${form}`,
        )
      : []),
  ].filter((key) => key && !key.endsWith(":undefined"));
  if (plan.unit && "create" in plan.unit)
    keys.push(`unit:${plan.unit.create.name}`);
  if (plan.location && "create" in plan.location)
    keys.push(`location:${plan.location.create.name}`);
  return keys;
};

export function openRequestOverlaps(
  database: Database,
  keys: ReadonlySet<string>,
  self: string | null,
) {
  if (
    store.openGroceryCount(database) > 100 ||
    (store.openSlotCount(database) > 100 &&
      !(self && frozenPlanLive(database, self)))
  )
    throw new OperationError(503, "grocery_overlaps_unbounded");
  return store
    .openGroceries(database, 100)
    .filter((row) => row.mutation_id !== self)
    .filter((row) => {
      const found = readRequestById(database, { id: row.id });
      if (!found) return false;
      let stored: unknown;
      try {
        stored = JSON.parse(found.plan);
      } catch {
        stored = null;
      }
      const other = groceryPlan.safeParse(stored);
      const productStep = listSteps(database, {
        request_id: found.id,
      }).find((step) => step.kind === "product");
      // An unreadable plan cannot prove it is unrelated.
      return (
        !other.success ||
        touches(other.data, found.food_id, productStep?.object_id).some((key) =>
          keys.has(key),
        )
      );
    })
    .map((row) => row.mutation_id)
    .sort();
}

export const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
// A stable decision id lets a retried bind replay.
const bindDecision = (mutationId: string) => {
  const derived = sha256(`${mutationId}:bind`)
    .slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  return isRunnerId(mutationId) ? `r${derived.slice(1)}` : derived;
};

export type GroceryRunStop =
  | GrocyFailure["reason"]
  | "response_withheld"
  | "uncertain"
  | "pantry_stopping"
  | "pantry_read_failed"
  | "grocery_plan_changed"
  | "grocery_product_changed"
  | "grocery_step_not_claimable"
  | "grocery_claim_lost";

export type GroceryService = ReturnType<typeof createGroceryService>;

export function createGroceryService({
  database,
  config,
  ownerId,
  clock,
  client,
  refresh,
  singleVariantVerified,
  report = () => {},
}: {
  database: Database;
  config: GrocyConfig | null;
  ownerId: number | null;
  clock: { now(): Date };
  client: ReturnType<typeof createGroceryClient>;
  refresh: () => Promise<unknown>;
  singleVariantVerified?: (issuer: string, productId: string) => boolean;
  report?: (code: string) => void;
}) {
  const owner = ownerId ?? 0;
  let stopping = false;
  // One engine process per database: the mutex holds the admitted plan until its request is stored and run.
  let active: { mutationId: string; hash?: string } | null = null;
  const tracked = new Set<Promise<unknown>>();
  function track<Value>(work: Promise<Value>) {
    tracked.add(work);
    const release = () => tracked.delete(work);
    work.then(release, release);
    return work;
  }
  const waiters: (() => void)[] = [];
  let pass: Promise<void> | null = null;
  let runAgain = false;
  let runningId: string | null = null;
  function wake(retry = true) {
    for (const resolve of waiters.splice(0)) resolve();
    if (!pass && !stopping && ownerId !== null)
      runFrozen(ownerId).catch((error: unknown) =>
        report(
          error instanceof OperationError ? error.code : "grocery_plan_changed",
        ),
      );
    else if (pass && retry) runAgain = true;
  }
  async function waitForActive() {
    while (active && !stopping)
      await new Promise<void>((resolve) => waiters.push(resolve));
    return !stopping;
  }
  function runFrozen(userId: number): Promise<void> {
    admit(userId);
    if (pass) {
      runAgain = true;
      return pass;
    }
    pass = track(
      (async () => {
        try {
          do {
            runAgain = false;
            await runFrozenPass(
              database,
              userId,
              waitForActive,
              async (...args) => {
                runningId = args[1].mutation_id;
                try {
                  return await executeReserved(...args);
                } finally {
                  runningId = null;
                }
              },
              groceryPlan.safeParse,
              () => clock.now().toISOString(),
            );
          } while (runAgain && !stopping);
        } finally {
          pass = null;
        }
      })(),
    );
    return pass;
  }
  function admit(userId: number) {
    if (!config || ownerId === null)
      throw new OperationError(503, "pantry_disabled");
    if (userId !== ownerId) throw new OperationError(403, "forbidden");
    if (stopping) throw new OperationError(503, "pantry_stopping");
  }
  /** A read's value; null only for a reused id Grocy does not have. */
  async function maybe<Value>(work: Promise<GrocyResult<Value> | undefined>) {
    const result = await work;
    if (result?.status === "ok") return result.value;
    if (result && "reason" in result && result.reason === "not_found")
      return null;
    throw new OperationError(503, "pantry_read_failed");
  }
  async function live<Value>(work: Promise<GrocyResult<Value> | undefined>) {
    const value = await maybe(work);
    if (value === null) throw new OperationError(503, "pantry_read_failed");
    return value;
  }
  async function checkVersion(options?: OperationOptions) {
    const result = await client.requireSupportedVersion(owner, options);
    if (result?.status === "ok") return null;
    return result && "reason" in result ? result.reason : "response_withheld";
  }
  function overlaps(plan: Plan, self: string | null) {
    return openRequestOverlaps(database, new Set(touches(plan)), self);
  }

  /** Read-only: every Grocy and local read the plan depends on, frozen into one value. */
  function* proposalReads(
    userId: number,
    input: Input,
    options?: OperationOptions,
    linked = false,
    checkProductLocation = false,
    batchIntent?: BatchIntent,
    ownMutationId?: string,
    expectedTargets: ExpectedTargets | undefined = batchIntent,
  ) {
    admit(userId);
    const row = readConnection(database);
    if (!row || row.reset_required || row.user_id !== ownerId)
      throw new OperationError(503, "pantry_reset_required");
    const version = yield* grocyRead(["version"], () => checkVersion(options));
    if (version) throw new OperationError(503, `grocy_${version}`.slice(0, 40));
    const issues: z.output<typeof issue>[] = [];
    const flag = (code: string, found: number | null = null) =>
      issues.push({ code, id: found });
    let food: z.output<typeof groceryProposal>["food"];
    let foodSeen: string | null = null;
    if ("food_id" in input.food) {
      const owned = selectFood(database, {
        user_id: userId,
        id: input.food.food_id,
      });
      if (!owned) throw new OperationError(404, "food_not_found");
      if (isContainerFood(database, userId, owned.id))
        throw new OperationError(409, "container_food_not_bindable");
      food = owned;
      foodSeen = store.foodFingerprint(owned);
    } else {
      checkOwnedFood(database, ownedFoodValues(input.food.create));
      food = input.food.create;
    }
    const unitInput = input.unit;
    const unit =
      "id" in unitInput
        ? yield* grocyRead(["unit", unitInput.id], () =>
            maybe(client.unit(owner, unitInput.id, options)),
          )
        : (yield* grocyRead(["unit-name", unitInput.create.name], () =>
            live(client.unitNamed(owner, unitInput.create.name, options)),
          ))[0];
    if ("id" in input.unit ? unit?.active !== 1 : unit)
      flag(
        "id" in input.unit
          ? unit
            ? "unit_inactive"
            : "unit_missing"
          : "unit_exists",
        "id" in input.unit ? input.unit.id : unit?.id,
      );
    if (substitutedTargetChanged(expectedTargets?.unit, unitInput, unit))
      flag("unit_changed");
    const locationInput = input.location;
    const location =
      "id" in locationInput
        ? yield* grocyRead(["location", locationInput.id], () =>
            maybe(client.location(owner, locationInput.id, options)),
          )
        : (yield* grocyRead(["location-name", locationInput.create.name], () =>
            live(
              client.locationNamed(owner, locationInput.create.name, options),
            ),
          ))[0];
    if ("id" in input.location ? location?.active !== 1 : location)
      flag(
        "id" in input.location
          ? location
            ? "location_inactive"
            : "location_missing"
          : "location_exists",
        "id" in input.location ? input.location.id : location?.id,
      );
    if (
      substitutedTargetChanged(
        expectedTargets?.location,
        locationInput,
        location,
      )
    )
      flag("location_changed");
    const productInput = input.product;
    const product =
      "id" in productInput
        ? yield* grocyRead(["product", productInput.id], () =>
            maybe(client.product(owner, productInput.id, options)),
          )
        : (yield* grocyRead(["product-name", productInput.create.name], () =>
            live(client.productNamed(owner, productInput.create.name, options)),
          ))[0];
    if (!("id" in input.product)) {
      if (product) flag("product_exists", product.id);
    } else if (product?.active !== 1)
      flag(product ? "product_inactive" : "product_missing", input.product.id);
    else if (product.enable_tare_weight_handling === 1)
      flag("product_tare", product.id);
    else {
      const unitMismatch =
        !("id" in input.unit) || product.qu_id_stock !== input.unit.id;
      // A stock-only batch reaches run's live check before it can claim a write.
      const deferUnitCheck =
        batchIntent &&
        !input.barcode &&
        "id" in input.unit &&
        "id" in input.location;
      if (unitMismatch && !deferUnitCheck)
        flag("unit_mismatch", product.qu_id_stock);
      else if (
        checkProductLocation &&
        (!("id" in input.location) || product.location_id !== input.location.id)
      )
        flag("product_changed", product.id);
    }
    if (
      substitutedTargetChanged(expectedTargets?.product, productInput, product)
    )
      flag("product_changed");
    const format = options?.trustedBarcodeFormat;
    let barcode =
      !linked && input.barcode
        ? {
            code: input.barcode.code,
            amount: input.barcode.amount,
            ...(format === undefined ? {} : { format }),
          }
        : null;
    if (barcode) {
      const rows = [];
      for (const form of groceryBarcode(barcode.code, barcode.format).forms)
        rows.push(
          ...(yield* grocyRead(["proposal-barcode", form], () =>
            live(client.barcodeRows(owner, form, options)),
          )),
        );
      const [taken] = rows;
      const onProduct =
        rows.length > 0 &&
        rows.every(
          (row) => "id" in input.product && row.product_id === input.product.id,
        );
      const amount = barcode.amount;
      // A kept barcode must scan the amount the person confirmed.
      if (
        onProduct &&
        rows.every(
          (row) => row.amount === amount && row.qu_id === product?.qu_id_stock,
        )
      )
        barcode = null;
      else if (onProduct) flag("barcode_differs", taken?.product_id);
      else if (taken)
        flag(
          "barcode_taken",
          rows.find(
            (row) =>
              !("id" in input.product) || row.product_id !== input.product.id,
          )?.product_id ?? taken.product_id,
        );
    }
    const seen =
      "food_id" in input.food
        ? readBindingToken(database, {
            user_id: userId,
            generation: row.generation,
            reference_id: input.food.food_id,
          })
        : null;
    if (
      seen &&
      (!("id" in input.product) || seen.product_id !== input.product.id)
    )
      flag("food_bound", seen.product_id);
    const plan = groceryPlan.parse({
      ...input,
      food:
        "food_id" in input.food
          ? input.food
          : { create: ownedFoodValues(input.food.create) },
      barcode,
      food_seen: foodSeen,
      generation: row.generation,
      restore_nonce: store.currentNonce(database),
      binding_seen: seen && {
        change_token: seen.change_token,
        status: seen.status,
      },
      overlaps: [],
    });
    if (!linked) plan.overlaps = overlaps(plan, ownMutationId ?? null);
    if (plan.overlaps.some(isRunnerId)) flag("reserved_overlap");
    return groceryProposal.parse({
      outcome: issues.length ? "blocked" : "plan",
      plan: issues.length ? null : plan,
      steps: planSteps(plan),
      issues,
      food: {
        name: food.name,
        serving_size: food.serving_size,
        serving_unit: food.serving_unit,
        kcal: food.kcal,
      },
    });
  }

  const propose = (...args: Parameters<typeof proposalReads>) =>
    runGrocy(proposalReads(...args));

  function* productLocationReads(
    userId: number,
    productId: number,
    options: OperationOptions,
  ) {
    admit(userId);
    const product = yield* grocyRead(["product", productId], () =>
      maybe(client.product(owner, productId, options)),
    );
    return product?.location_id ?? null;
  }

  /** The caller's own request; the configured owner also reaches any listed open request. */
  function lookup(userId: number, mutationId: string) {
    if (isRunnerId(mutationId)) return null;
    const own = store.readGrocery(database, userId, mutationId);
    if (own || userId !== ownerId) return own;
    const open = store
      .openPublicGroceries(database, 100)
      .find((row) => row.mutation_id === mutationId.toLowerCase());
    return open ? store.readGrocery(database, open.user_id, mutationId) : null;
  }

  function view(
    userId: number,
    mutationId: string,
    stopped: string | null = null,
    candidates: z.output<typeof request>["candidates"] = null,
    readAs?: number,
    recovery?: z.output<typeof reservedRecovery>,
  ) {
    const found =
      readAs === undefined
        ? lookup(userId, mutationId)
        : store.readGrocery(database, readAs, mutationId);
    return groceryStatus.parse({
      request: found && {
        mutation_id: found.request.mutation_id,
        state: found.request.state,
        food_id: found.request.food_id,
        generation: found.request.generation,
        steps: found.steps.map(
          ({ product_id, stock_log_max, stock_marker, updated_at, ...step }) =>
            step,
        ),
        stopped,
        candidates,
      },
      open:
        userId === ownerId
          ? store.openPublicGroceries(database, 100).map((row) => ({
              mutation_id: row.mutation_id,
              state: row.state,
            }))
          : [],
      restore_nonce: store.currentNonce(database),
      ...(recovery && { recovery }),
    });
  }

  type Steps = NonNullable<ReturnType<typeof store.readGrocery>>["steps"];
  const resolved = (
    plan: Plan,
    steps: Steps,
    kind: "unit" | "location" | "product",
  ) => {
    const reuse = plan[kind];
    return "id" in reuse
      ? reuse.id
      : (steps.find((step) => step.kind === kind)?.object_id ?? 0);
  };
  const defaultDays = (plan: Plan) =>
    plan.best_before_date === "never" ? neverExpires.defaultDays : 0;
  /** The generation, a reused food's serving and nutrients, and the binding are still what the plan froze. */
  function frozen(reader: Database, plan: Plan, stored: store.GroceryRequest) {
    const food = selectFood(reader, {
      user_id: stored.user_id,
      id: stored.food_id,
    });
    const binding = store.groceryBinding(reader, stored);
    return (
      stored.generation === plan.generation &&
      !!food &&
      store.foodFingerprint(food) === stored.food_fingerprint &&
      (plan.food_seen === null || plan.food_seen === stored.food_fingerprint) &&
      (binding?.change_token ?? null) ===
        (plan.binding_seen?.change_token ?? null) &&
      (binding?.status ?? null) === (plan.binding_seen?.status ?? null)
    );
  }
  // Runs only after the purchase is committed; a failed refresh stays visible on the pantry read.
  const queueRefresh = () =>
    void refresh().catch(() => report("pantry_refresh_failed"));

  function bind(
    mutationId: string,
    fence?: BatchFence,
    recovery?: {
      mutationId: string;
      restoreNonce: string;
      number: number;
      transactionId: string;
    },
    scope?: WriteScope,
  ) {
    const found = store.readGrocery(database, owner, mutationId);
    if (!found || (found.request.state !== "binding_pending" && !recovery))
      return null;
    const plan = groceryPlan.parse(JSON.parse(found.request.plan));
    try {
      store.bindGrocery(
        database,
        {
          ownerId,
          userId: owner,
          mutationId:
            recovery?.mutationId ?? bindDecision(found.request.mutation_id),
          requestId: found.request.id,
          fence,
          restoreNonce: recovery?.restoreNonce ?? store.currentNonce(database),
          restoredPurchase: recovery,
          expected: plan.binding_seen,
          binding: {
            product_id: resolved(plan, found.steps, "product"),
            stock_unit_id: resolved(plan, found.steps, "unit"),
            quantity_per_serving: plan.quantity_per_serving,
          },
        },
        clock,
        scope,
      );
      return null;
    } catch (caught) {
      if (caught instanceof OperationError) return caught.code;
      throw caught;
    }
  }

  async function send(
    plan: Plan,
    kind: store.StepKind,
    steps: Steps,
    stockMarker: string | null,
    options?: OperationOptions,
  ) {
    const unitId = resolved(plan, steps, "unit");
    const locationId = resolved(plan, steps, "location");
    const productId = resolved(plan, steps, "product");
    if (kind === "unit" && "create" in plan.unit)
      return client.createUnit(owner, plan.unit.create, options);
    if (kind === "location" && "create" in plan.location)
      return client.createLocation(owner, plan.location.create, options);
    if (kind === "product" && "create" in plan.product)
      return client.createProduct(
        owner,
        {
          name: plan.product.create.name,
          location_id: locationId,
          qu_id_stock: unitId,
          default_best_before_days: defaultDays(plan),
        },
        options,
      );
    if (kind === "barcode" && plan.barcode)
      return client.createBarcode(
        owner,
        {
          product_id: productId,
          barcode: plan.barcode.code,
          qu_id: unitId,
          amount: plan.barcode.amount,
        },
        options,
      );
    if (!stockMarker) throw new Error("Stock add claim is missing its marker");
    return client.addStock(
      owner,
      productId,
      { ...addOf(plan, locationId), note: stockMarker },
      options,
    );
  }

  function checkDependency<Value>(
    read: GrocyResult<Value> | undefined,
    matches: (value: Value) => boolean,
    missingIsChange = false,
  ) {
    if (read?.status === "ok")
      return matches(read.value) ? null : "grocery_product_changed";
    if (
      missingIsChange &&
      read &&
      "reason" in read &&
      read.reason === "not_found"
    )
      return "grocery_product_changed";
    return "pantry_read_failed";
  }

  async function checkResumedStep(
    plan: Plan,
    kind: Exclude<store.StepKind, "stock_add">,
    steps: Steps,
    options?: OperationOptions,
  ) {
    const empty = (rows: unknown[]) => rows.length === 0;
    const isActive = (row: { active: number }) => row.active === 1;
    switch (kind) {
      case "unit":
        if (!("create" in plan.unit)) return "grocery_plan_changed";
        return checkDependency(
          await client.unitNamed(owner, plan.unit.create.name, options),
          empty,
        );
      case "location":
        if (!("create" in plan.location)) return "grocery_plan_changed";
        return checkDependency(
          await client.locationNamed(owner, plan.location.create.name, options),
          empty,
        );
      case "product": {
        if (!("create" in plan.product)) return "grocery_plan_changed";
        const name = checkDependency(
          await client.productNamed(owner, plan.product.create.name, options),
          empty,
        );
        if (name) return name;
        const location = checkDependency(
          await client.location(
            owner,
            resolved(plan, steps, "location"),
            options,
          ),
          isActive,
          true,
        );
        if (location) return location;
        return checkDependency(
          await client.unit(owner, resolved(plan, steps, "unit"), options),
          isActive,
          true,
        );
      }
      case "barcode": {
        if (!plan.barcode) return "grocery_plan_changed";
        const unitId = resolved(plan, steps, "unit");
        const unit = checkDependency(
          await client.unit(owner, unitId, options),
          isActive,
          true,
        );
        if (unit) return unit;
        const product = checkDependency(
          await client.product(
            owner,
            resolved(plan, steps, "product"),
            options,
          ),
          (row) =>
            isActive(row) &&
            row.enable_tare_weight_handling === 0 &&
            row.qu_id_stock === unitId,
          true,
        );
        if (product) return product;
        for (const form of groceryBarcode(
          plan.barcode.code,
          plan.barcode.format,
        ).forms) {
          const barcode = checkDependency(
            await client.barcodeRows(owner, form, options),
            empty,
          );
          if (barcode) return barcode;
        }
        return null;
      }
    }
  }

  /** Sends each claimed step once and stops at the first step that is not confirmed. */
  async function run(
    mutationId: string,
    plan: Plan,
    resumed: boolean,
    options?: OperationOptions,
    fence?: BatchFence,
  ): Promise<GroceryRunStop | { bindingStop: string | null } | null> {
    while (true) {
      const found = store.readGrocery(database, owner, mutationId);
      if (!found) throw new Error("Grocery request missing");
      if (found.request.state === "binding_pending")
        return { bindingStop: bind(mutationId, fence) };
      const next = found.steps.find(
        (step) => step.state !== "confirmed" && step.state !== "adopted",
      );
      if (found.request.state !== "open" || next?.state !== "pending")
        return null;
      if (stopping) return "pantry_stopping";
      const linked = !fence && isRunnerId(mutationId);
      const version = await checkVersion(options);
      if (version) return linked ? "pantry_read_failed" : version;
      const kind = next.kind as store.StepKind;
      let add: { product_id: number; stock_log_max: number } | undefined;
      if (kind === "stock_add") {
        const productId = resolved(plan, found.steps, "product");
        const max = await client.stockLogMax(owner, productId, options);
        if (max?.status !== "ok") return "pantry_read_failed";
        const locationId = resolved(plan, found.steps, "location");
        const location = await client.location(owner, locationId, options);
        const product = await client.product(owner, productId, options);
        const gone = (read: typeof product | typeof location) =>
          read?.status !== "ok" &&
          !(read && "reason" in read && read.reason === "not_found");
        if (gone(product) || gone(location)) return "pantry_read_failed";
        // Grocy 4.7.1 adds to a missing location, and a tare or unit change alters what the amount means.
        if (
          product?.status !== "ok" ||
          location?.status !== "ok" ||
          product.value.active !== 1 ||
          product.value.enable_tare_weight_handling === 1 ||
          product.value.qu_id_stock !== resolved(plan, found.steps, "unit") ||
          location.value.active !== 1
        )
          return "grocery_product_changed";
        add = { product_id: productId, stock_log_max: max.value };
      } else if (resumed) {
        // A replay skips re-proposal, so its Grocy reads may be stale.
        const changed = await checkResumedStep(
          plan,
          kind,
          found.steps,
          options,
        );
        if (changed) return changed;
      }
      // The reads above can outlast a shutdown or a local edit; neither may lead to a send.
      if (stopping) return "pantry_stopping";
      if (!frozen(database, plan, found.request)) return "grocery_plan_changed";
      const claim = store.claimGroceryStep(
        database,
        { request_id: found.request.id, number: next.number },
        clock,
        add,
        fence,
      );
      if (!claim) return "grocery_step_not_claimable";
      const result = await send(
        plan,
        kind,
        found.steps,
        claim.stock_marker,
        options,
      );
      if (!store.finalizeGroceryStep(database, claim, result, clock))
        return "grocery_claim_lost";
      if (result?.status !== "confirmed")
        return result && "reason" in result ? result.reason : "uncertain";
      if (kind === "stock_add") queueRefresh();
    }
  }

  type ExecutionRequest = {
    mutation_id: string;
    plan: Plan;
    batchIntent?: BatchIntent;
  };

  async function execute(
    userId: number,
    request: ExecutionRequest,
    options?: OperationOptions,
    fence?: BatchFence,
  ) {
    if (!fence) refuseReserved(request.mutation_id);
    return executePlan(userId, request, options, fence);
  }

  async function executeReserved(
    userId: number,
    request: ExecutionRequest,
    options?: OperationOptions,
  ) {
    if (!isRunnerId(request.mutation_id))
      throw new OperationError(400, "invalid_request");
    return executePlan(userId, request, options);
  }

  async function executePlan(
    userId: number,
    request: ExecutionRequest,
    options?: OperationOptions,
    fence?: BatchFence,
  ) {
    const format = fence ? undefined : options?.trustedBarcodeFormat;
    const { plan } = request;
    const input =
      format && plan.barcode
        ? {
            ...request,
            plan: { ...plan, barcode: { ...plan.barcode, format } },
          }
        : request;
    const mutationId = input.mutation_id.toLowerCase();
    const text = canonical(input.plan);
    const hash = sha256(text);
    const reservation = assertGroceryRequestAccess(
      database,
      userId,
      mutationId,
      fence,
      clock.now().getTime(),
    );
    if (reservation && reservation.plan !== text)
      throw new OperationError(409, "grocery_plan_changed");
    const readAs = isRunnerId(mutationId) ? userId : undefined;
    const known = store.readGrocery(database, userId, mutationId);
    if (known && known.request.plan_hash !== hash)
      throw new OperationError(409, "grocery_conflict");
    if (known && !["open", "binding_pending"].includes(known.request.state))
      return view(userId, mutationId, null, null, readAs);
    admit(userId);
    if (
      !fence &&
      isRunnerId(mutationId) &&
      known?.request.state === "open" &&
      !frozenPlanLive(database, mutationId)
    )
      throw new OperationError(409, "grocery_plan_changed");
    if (active)
      throw active.hash === undefined || active.mutationId !== mutationId
        ? new OperationError(409, "grocery_busy")
        : active.hash === hash
          ? new OperationError(409, "grocery_in_progress")
          : new OperationError(409, "grocery_conflict");
    const admitted = { mutationId, hash };
    active = admitted;
    const work = (async () => {
      if (!known || (fence && store.unclaimed(known))) {
        const {
          food_seen: _food,
          generation: _generation,
          restore_nonce: _nonce,
          binding_seen: _seen,
          overlaps: _overlaps,
          ...rest
        } = input.plan;
        const batchIntent = fence ? input.batchIntent : undefined;
        const barcode = batchIntent?.barcode ?? rest.barcode;
        const fresh = await propose(
          userId,
          { ...rest, barcode },
          {
            ...options,
            trustedBarcodeFormat: barcode?.format,
          },
          false,
          !!batchIntent &&
            "create" in batchIntent.product &&
            "id" in rest.product,
          batchIntent,
          mutationId,
        );
        if (!fresh.plan || canonical(fresh.plan) !== text)
          throw new OperationError(409, "grocery_plan_changed");
        if (stopping) throw new OperationError(503, "pantry_stopping");
        if (!known)
          writeTransaction(database, (scope) => {
            if (!fence && isRunnerId(mutationId)) {
              const frozenPlan = frozenPlanLive(database, mutationId);
              if (
                frozenPlan?.user_id !== userId ||
                frozenPlan.plan !== text ||
                openRequestOverlaps(
                  database,
                  new Set(touches(input.plan)),
                  mutationId,
                ).length
              )
                throw new OperationError(409, "grocery_plan_changed");
            }
            const stored = store.insertGroceryRequest(
              scope,
              {
                ownerId,
                userId,
                mutationId,
                plan: text,
                fence,
                generation: input.plan.generation,
                restoreNonce: input.plan.restore_nonce,
                steps: fresh.steps,
                food:
                  "food_id" in input.plan.food
                    ? input.plan.food
                    : { values: ownedFoodValues(input.plan.food.create) },
              },
              clock,
            );
            // A reset or food edit during the re-proposal's Grocy reads rolls the insert back.
            if (!frozen(scopeDatabase(scope), input.plan, stored.request))
              throw new OperationError(409, "grocery_plan_changed");
          });
      }
      const stopped = await run(
        mutationId,
        input.plan,
        !!known,
        options,
        fence,
      );
      return view(
        userId,
        mutationId,
        stopped && typeof stopped === "object" ? stopped.bindingStop : stopped,
        null,
        readAs,
      );
    })().finally(() => {
      if (active === admitted) {
        active = null;
        wake(runningId !== mutationId);
      }
    });
    return track(work);
  }

  /** Every planned field of the object, or the whole purchase after the proved maximum, must match. */
  async function verify(
    plan: Plan,
    steps: Steps,
    number: number,
    proof: { object_id?: number; transaction_id?: string },
    options?: OperationOptions,
    restoredPurchase = false,
  ) {
    const target = steps.find((step) => step.number === number);
    if (
      !target ||
      (restoredPurchase
        ? target.state !== "confirmed" || target.kind !== "stock_add"
        : target.state !== "uncertain")
    )
      throw new OperationError(409, "grocery_step_not_adoptable");
    if ((target.kind === "stock_add") !== (proof.transaction_id !== undefined))
      throw new OperationError(400, "grocery_proof_ambiguous");
    const unitId = resolved(plan, steps, "unit");
    const locationId = resolved(plan, steps, "location");
    const productId = resolved(plan, steps, "product");
    const objectId = proof.object_id ?? 0;
    let matches = false;
    if (target.kind === "stock_add") {
      const read = await client.transaction(
        owner,
        proof.transaction_id ?? "",
        options,
      );
      // Any definite Grocy answer that is not this purchase is a mismatch, not an outage.
      if (
        read?.status !== "ok" &&
        !(read && "httpStatus" in read && (read.httpStatus ?? 500) < 500)
      )
        throw new OperationError(503, "pantry_read_failed");
      const rows = read?.status === "ok" ? read.value : null;
      matches =
        !!rows &&
        (!restoredPurchase || target.transaction_id === proof.transaction_id) &&
        target.product_id === productId &&
        rows.every((row) => row.id > (target.stock_log_max ?? 0)) &&
        purchaseMatches(rows, productId, addOf(plan, locationId));
    } else if (target.kind === "unit" && "create" in plan.unit) {
      const unit = await maybe(client.unit(owner, objectId, options));
      matches =
        unit?.active === 1 &&
        unit.name === plan.unit.create.name &&
        unit.name_plural === plan.unit.create.name_plural;
    } else if (target.kind === "location" && "create" in plan.location) {
      const location = await maybe(client.location(owner, objectId, options));
      matches =
        location?.active === 1 && location.name === plan.location.create.name;
    } else if (target.kind === "product" && "create" in plan.product) {
      const product = await maybe(client.product(owner, objectId, options));
      matches =
        product?.active === 1 &&
        product.name === plan.product.create.name &&
        product.location_id === locationId &&
        [
          product.qu_id_stock,
          product.qu_id_purchase,
          product.qu_id_consume,
          product.qu_id_price,
        ].every((unit) => unit === unitId) &&
        product.default_best_before_days === defaultDays(plan) &&
        product.min_stock_amount === 0 &&
        product.enable_tare_weight_handling === 0;
    } else if (target.kind === "barcode" && plan.barcode) {
      const barcode = await maybe(client.barcode(owner, objectId, options));
      matches =
        barcode?.product_id === productId &&
        barcode.barcode === plan.barcode.code &&
        barcode.qu_id === unitId &&
        barcode.amount === plan.barcode.amount;
    }
    if (!matches) throw new OperationError(409, "grocery_proof_mismatch");
    return target.kind === "stock_add"
      ? { transaction_id: proof.transaction_id ?? "", product_id: productId }
      : { object_id: objectId };
  }

  type Recorded = NonNullable<ReturnType<typeof store.readGrocery>>;
  type Proof = Parameters<typeof verify>[3];
  async function batchCandidates(
    userId: number,
    found: Recorded,
    number: number,
    options: OperationOptions,
  ) {
    admit(userId);
    const plan = groceryPlan.parse(JSON.parse(found.request.plan));
    const target = found.steps.find((step) => step.number === number);
    const matches = async (proof: Proof, readOptions = options) => {
      try {
        await verify(plan, found.steps, number, proof, readOptions);
        return true;
      } catch (error) {
        if (
          error instanceof OperationError &&
          error.code === "grocery_proof_mismatch"
        )
          return false;
        throw error;
      }
    };
    const { unit, location, product, barcode } = plan;
    let objects: { id: number }[] = [];
    if (target?.kind === "unit" && "create" in unit)
      objects = await live(client.unitNamed(owner, unit.create.name, options));
    if (target?.kind === "location" && "create" in location)
      objects = await live(
        client.locationNamed(owner, location.create.name, options),
      );
    if (target?.kind === "product" && "create" in product)
      objects = await live(
        client.productNamed(owner, product.create.name, options),
      );
    if (target?.kind === "barcode" && barcode)
      objects = await live(client.barcodeRows(owner, barcode.code, options));
    const object_id = objects[0]?.id;
    return {
      object_ids:
        object_id && (await matches({ object_id })) ? [object_id] : [],
      transaction_ids: [],
      complete: true,
    };
  }

  async function batchPurchase(
    userId: number,
    marker: string,
    options: OperationOptions,
  ) {
    admit(userId);
    const read = await client.purchaseByMarker(owner, marker, options);
    if (read?.status !== "ok")
      throw new OperationError(409, "grocery_purchase_read_retry");
    return read.value[0] ?? null;
  }

  function adoptBatchProof(
    scope: WriteScope,
    input: Parameters<typeof store.adoptGroceryStep>[1],
  ) {
    const adopted = store.adoptGroceryStep(database, input, clock, scope);
    if (adopted.state === "binding_pending" && !adopted.replayed)
      afterCommit(scope, queueRefresh, () => report("pantry_refresh_failed"));
  }

  async function adopt(
    userId: number,
    input: {
      mutation_id: string;
      request_mutation_id: string;
      number: number;
      restore_nonce: string;
      object_id?: number;
      transaction_id?: string;
    },
    fence?: BatchFence,
    reserved = false,
  ) {
    if (reserved) admit(userId);
    if (
      (input.object_id === undefined) ===
      (input.transaction_id === undefined)
    )
      throw new OperationError(400, "grocery_proof_ambiguous");
    const found = store.readGrocery(
      database,
      userId,
      input.request_mutation_id,
    );
    if (!found) throw new OperationError(404, "grocery_not_found");
    assertGroceryRequestAccess(
      database,
      userId,
      found.request.mutation_id,
      fence,
      clock.now().getTime(),
      "reconcile",
    );
    const plan = groceryPlan.parse(JSON.parse(found.request.plan));
    // Replays do not need a fresh vendor read.
    const decided = readDecision(database, {
      user_id: userId,
      mutation_id: input.mutation_id.toLowerCase(),
    });
    const restoredPurchase =
      reserved &&
      found.request.restore_nonce !== store.currentNonce(database) &&
      (found.request.state === "binding_pending" ||
        (found.request.state === "completed" && decided?.decision === "bind"));
    if (!decided) admit(userId);
    const proof = decided
      ? input.object_id !== undefined
        ? { object_id: input.object_id }
        : {
            transaction_id: input.transaction_id ?? "",
            product_id: resolved(plan, found.steps, "product"),
          }
      : await verify(
          plan,
          found.steps,
          input.number,
          input,
          undefined,
          restoredPurchase,
        );
    if (restoredPurchase && typeof proof.transaction_id === "string") {
      const stopped = bind(found.request.mutation_id, undefined, {
        mutationId: input.mutation_id,
        restoreNonce: input.restore_nonce,
        number: input.number,
        transactionId: proof.transaction_id,
      });
      return view(userId, input.request_mutation_id, stopped, null, userId);
    }
    const adopted = store.adoptGroceryStep(
      database,
      {
        ownerId,
        userId,
        mutationId: input.mutation_id,
        requestId: found.request.id,
        fence,
        reserved,
        number: input.number,
        restoreNonce: input.restore_nonce,
        proof,
      },
      clock,
    );
    if (adopted.state === "binding_pending" && !adopted.replayed)
      queueRefresh();
    const stopped =
      found.request.user_id === ownerId
        ? bind(found.request.mutation_id, fence)
        : null;
    return view(
      userId,
      input.request_mutation_id,
      stopped,
      null,
      reserved ? userId : undefined,
    );
  }

  function abandon(
    userId: number,
    input: { mutation_id: string; request_mutation_id: string },
    reserved = false,
  ) {
    if (reserved) admit(userId);
    else refuseReserved(input.request_mutation_id);
    refuseReserved(input.mutation_id);
    const decided = readDecision(database, {
      user_id: userId,
      mutation_id: input.mutation_id.toLowerCase(),
    });
    // A recorded abandon replays through its request, which has left the open list.
    const recorded =
      decided && readRequestById(database, { id: decided.request_id });
    const found = reserved
      ? store.readGrocery(database, userId, input.request_mutation_id)
      : recorded &&
          recorded.mutation_id === input.request_mutation_id.toLowerCase()
        ? store.readGrocery(database, recorded.user_id, recorded.mutation_id)
        : lookup(userId, input.request_mutation_id);
    if (!found) throw new OperationError(404, "grocery_not_found");
    if (!decided && stopping) throw new OperationError(503, "pantry_stopping");
    store.abandonGrocery(
      database,
      {
        ownerId,
        userId,
        mutationId: input.mutation_id,
        requestId: found.request.id,
        reserved,
      },
      clock,
    );
    return view(
      userId,
      input.request_mutation_id,
      null,
      null,
      found.request.user_id,
    );
  }

  /** Candidates come only from the request's own live connection; a failed read lists none and is incomplete. */
  async function status(userId: number, mutationId?: string, reserved = false) {
    if (mutationId === undefined) {
      admit(userId);
      return view(userId, "");
    }
    if (reserved) admit(userId);
    else refuseReserved(mutationId);
    const found = reserved
      ? store.readGrocery(database, userId, mutationId)
      : lookup(userId, mutationId);
    if (!found) throw new OperationError(404, "grocery_not_found");
    const add = found.steps.find(
      (step) =>
        step.kind === "stock_add" &&
        (step.state === "uncertain" ||
          (reserved &&
            ["confirmed", "abandoned", "adopted"].includes(step.state))),
    );
    const row = readConnection(database);
    const ownConnection =
      !!config &&
      userId === ownerId &&
      !!row &&
      !row.reset_required &&
      row.user_id === found.request.user_id &&
      row.generation === found.request.generation &&
      row.url === found.request.url &&
      row.username === found.request.username;
    let candidates: z.output<typeof request>["candidates"] = null;
    const purchases: z.output<typeof purchaseAdvice>[] = [];
    if (ownConnection && add?.product_id && add.stock_log_max !== null) {
      const after = await client.purchasesAfter(
        owner,
        add.product_id,
        add.stock_log_max,
        10,
      );
      if (reserved && after?.status === "ok") {
        for (const row of after.value.rows) {
          if (row.undone === 0) purchases.push(purchaseAdvice.parse(row));
        }
      }
      candidates =
        after?.status === "ok"
          ? {
              transactions: [
                ...new Set(
                  after.value.rows
                    .filter((row) => row.undone === 0)
                    .map((row) => row.transaction_id),
                ),
              ],
              complete: after.value.complete,
            }
          : { transactions: [], complete: false };
    }
    const currentNonce = store.currentNonce(database);
    const restored = found.request.restore_nonce !== currentNonce;
    const adopt =
      ownConnection && !active && found.request.state === "open" && !restored
        ? found.steps.find((entry) => entry.state === "uncertain")
        : ownConnection &&
            !active &&
            found.request.state === "binding_pending" &&
            restored &&
            add?.state === "confirmed"
          ? add
          : undefined;
    return view(
      userId,
      mutationId,
      null,
      candidates,
      reserved ? userId : undefined,
      reserved
        ? {
            abandon:
              !active &&
              (found.request.state === "open" ||
                found.request.state === "binding_pending") &&
              !found.steps.some((entry) => entry.state === "sending"),
            adopt: adopt
              ? {
                  number: adopt.number,
                  kind: step.shape.kind.parse(adopt.kind),
                  transaction_id: adopt.transaction_id,
                }
              : null,
            purchases,
          }
        : undefined,
    );
  }

  async function adoptWithLock(
    userId: number,
    input: Parameters<typeof adopt>[1],
    fence?: BatchFence,
    reserved = false,
  ) {
    if (active) throw new OperationError(409, "grocery_busy");
    const admitted = { mutationId: input.request_mutation_id.toLowerCase() };
    active = admitted;
    return track(
      adopt(userId, input, fence, reserved).finally(() => {
        if (active === admitted) {
          active = null;
          wake();
        }
      }),
    );
  }
  const mapping = createGroceryMappingService({
    database,
    client,
    admit,
    singleVariantVerified,
    clock,
    parsePlan: (text) => groceryPlan.parse(JSON.parse(text)),
  });
  return {
    saveMapping: mapping.saveMapping,
    lookupMapping: (...args: Parameters<typeof mapping.lookupMapping>) =>
      track(mapping.lookupMapping(...args)),
    ignoreKey: mapping.ignoreKey,
    unignoreKey: mapping.unignoreKey,
    readIgnored: mapping.readIgnored,
    decideLine: (...args: Parameters<typeof mapping.decideLineReads>) =>
      track(runGrocy(mapping.decideLineReads(...args))),
    decideLineReads: mapping.decideLineReads,
    propose: (userId: number, input: Input, options?: OperationOptions) =>
      track(propose(userId, input, options)),
    hasLineEvidence: mapping.hasLineEvidence,
    productLocationReads,
    proposalReads,
    proposeLinkedReads: (
      userId: number,
      input: Input,
      options?: OperationOptions,
      checkProductLocation = false,
      expectedTargets?: ExpectedTargets,
    ) =>
      proposalReads(
        userId,
        input,
        options,
        true,
        checkProductLocation,
        undefined,
        undefined,
        expectedTargets,
      ),
    proposeLinked: (
      userId: number,
      input: Input,
      options?: OperationOptions,
      checkProductLocation = false,
    ) => track(propose(userId, input, options, true, checkProductLocation)),
    status: (userId: number, mutationId?: string) =>
      track(status(userId, mutationId)),
    execute,
    executeReserved,
    runFrozen,
    batchCandidates: (...args: Parameters<typeof batchCandidates>) =>
      track(batchCandidates(...args)),
    verifyBatchProof(
      userId: number,
      found: Recorded,
      proof: Proof & { number: number },
      options: OperationOptions,
    ) {
      admit(userId);
      const plan = groceryPlan.parse(JSON.parse(found.request.plan));
      return track(verify(plan, found.steps, proof.number, proof, options));
    },
    batchPurchase: (...args: Parameters<typeof batchPurchase>) =>
      track(batchPurchase(...args)),
    adoptBatchProof,
    bindBatchPurchase: (
      scope: WriteScope,
      mutationId: string,
      fence: BatchFence,
    ) => bind(mutationId, fence, undefined, scope),
    adopt: async (
      userId: number,
      input: Parameters<typeof adopt>[1],
      fence?: BatchFence,
    ) => {
      refuseReserved(input.request_mutation_id);
      refuseReserved(input.mutation_id);
      if (!fence) return track(adopt(userId, input));
      return adoptWithLock(userId, input, fence);
    },
    adoptReserved: (userId: number, input: Parameters<typeof adopt>[1]) =>
      adoptWithLock(userId, input, undefined, true),
    abandonReserved(userId: number, input: Parameters<typeof abandon>[1]) {
      if (active) throw new OperationError(409, "grocery_busy");
      return abandon(userId, input, true);
    },
    statusReserved: (userId: number, mutationId: string) =>
      track(status(userId, mutationId, true)),
    executeInFlight: () => active !== null,
    abandon,
    /** Refuses new work, then waits for every send to record its result before the database closes. */
    stop() {
      stopping = true;
      wake();
      return Promise.allSettled([...tracked]).then(() => {});
    },
  };
}
