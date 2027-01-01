import type { Database } from "better-sqlite3";
import { z } from "zod";
import {
  checkOwnedFood,
  ownedFoodInput,
  ownedFoodValues,
} from "../foods/create.ts";
import type { GrocyResult } from "../grocy/client.ts";
import { type createGroceryClient, findable } from "../grocy/grocery.ts";
import type { OperationOptions } from "../operations/registry.ts";
import { OperationError } from "../operations/registry.ts";
import { isContainerFood } from "../prep/container-food.ts";
import { readBindingToken } from "../queries/grocery/read-binding-token.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectFood } from "../queries/select-food.ts";
import { groceryBarcode } from "./barcode.ts";
import { grocyRead } from "./grocy-reads.ts";
import { isRunnerId, runnerId } from "./reserved-ids.ts";
import * as store from "./store.ts";
import { currentNonce, foodFingerprint } from "./store.ts";

export const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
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
export const normalizedGroceryName = (value: string) =>
  value.trim().replace(/\s+/g, " ").toLowerCase();

const issue = z.strictObject({ code: z.string(), id: id.nullable() });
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
type Input = z.output<typeof groceryInput>;
type Plan = z.output<typeof groceryPlan>;
type BatchIntent = Pick<Plan, "unit" | "location" | "product" | "barcode">;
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
export function createProposalReads({
  database,
  ownerId,
  owner,
  client,
  admit,
  checkVersion,
  maybe,
  live,
  overlaps,
}: {
  database: Database;
  ownerId: number | null;
  owner: number;
  client: Pick<
    ReturnType<typeof createGroceryClient>,
    | "unit"
    | "unitNamed"
    | "location"
    | "locationNamed"
    | "product"
    | "productNamed"
    | "barcodeRows"
  >;
  admit: (userId: number) => void;
  checkVersion: (options?: OperationOptions) => Promise<string | null>;
  maybe: <Value>(
    work: Promise<GrocyResult<Value> | undefined>,
  ) => Promise<Value | null>;
  live: <Value>(
    work: Promise<GrocyResult<Value> | undefined>,
  ) => Promise<Value>;
  overlaps: (plan: Plan, self: string | null) => string[];
}) {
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
      foodSeen = foodFingerprint(owned);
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
      restore_nonce: currentNonce(database),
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

  return { proposalReads, productLocationReads };
}
