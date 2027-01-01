import type { Database } from "better-sqlite3";
import type { z } from "zod";
import type { OperationOptions } from "../operations/registry.ts";
import { OperationError } from "../operations/registry.ts";
import { readBindingToken } from "../queries/grocery/read-binding-token.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectFood } from "../queries/select-food.ts";
import { type BarcodeFormat, groceryBarcode } from "./barcode.ts";
import { grocyRead } from "./grocy-reads.ts";

type Target =
  | { id: number }
  | { create: { name: string } | { name: string; name_plural: string } };
type Food = {
  name: string;
  serving_size: number | null;
  serving_unit: string | null;
  kcal: number | null;
};
type ProposalInput = {
  food: { food_id: number } | { create: Food };
  unit: Target;
  location: Target;
  product: Target;
  barcode: { code: string; amount: number; format?: BarcodeFormat } | null;
  amount: number;
  purchased_date: string;
  best_before_date: string;
  quantity_per_serving: number;
};
type ProposalPlan = ProposalInput & {
  food_seen: string | null;
  generation: number;
  restore_nonce: string;
  binding_seen: { change_token: string; status: string } | null;
  overlaps: string[];
};
type Row = {
  id: number;
  name: string;
  active: number;
  name_plural?: string | null;
};
type Product = Row & {
  qu_id_stock: number;
  location_id: number;
  enable_tare_weight_handling: number;
};
type BarcodeRow = {
  product_id: number;
  amount: number | null;
  qu_id: number | null;
};
type ReadResult<Value, Failure> =
  | { status: "ok" | "confirmed"; value: Value }
  | Failure
  | undefined;
type ReadMethod<Value, Failure> = (
  owner: number,
  key: number,
  options?: OperationOptions,
) => Promise<ReadResult<Value, Failure>>;
type NamedReadMethod<Value, Failure> = (
  owner: number,
  key: string,
  options?: OperationOptions,
) => Promise<ReadResult<Value[], Failure>>;

export function createProposalReads<
  Input extends ProposalInput,
  Plan extends Input & ProposalPlan,
  Proposal extends { food: Food },
  Failure,
  Values,
>({
  database,
  ownerId,
  owner,
  client,
  admit,
  checkVersion,
  maybe,
  live,
  checkOwnedFood,
  ownedFoodValues,
  isContainerFood,
  store,
  groceryPlan,
  groceryProposal,
  issue,
  overlaps,
  isRunnerId,
  normalizedGroceryName,
}: {
  database: Database;
  ownerId: number | null;
  owner: number;
  client: {
    unit: ReadMethod<Row, Failure>;
    unitNamed: NamedReadMethod<Row, Failure>;
    location: ReadMethod<Row, Failure>;
    locationNamed: NamedReadMethod<Row, Failure>;
    product: ReadMethod<Product, Failure>;
    productNamed: NamedReadMethod<Product, Failure>;
    barcodeRows: NamedReadMethod<BarcodeRow, Failure>;
  };
  admit: (userId: number) => void;
  checkVersion: (options?: OperationOptions) => Promise<string | null>;
  maybe: <Value>(
    work: Promise<ReadResult<Value, Failure>>,
  ) => Promise<Value | null>;
  live: <Value>(work: Promise<ReadResult<Value, Failure>>) => Promise<Value>;
  checkOwnedFood: (database: Database, values: Values) => unknown;
  ownedFoodValues: (
    input: Extract<Input["food"], { create: unknown }>["create"],
  ) => Values;
  isContainerFood: (
    database: Database,
    userId: number,
    foodId: number,
  ) => boolean;
  store: {
    foodFingerprint: (
      food: NonNullable<ReturnType<typeof selectFood>>,
    ) => string;
    currentNonce: (database: Database) => string;
  };
  groceryPlan: z.ZodType<Plan>;
  groceryProposal: z.ZodType<Proposal>;
  issue: z.ZodType<{ code: string; id: number | null }>;
  overlaps: (plan: Plan, self: string | null) => string[];
  isRunnerId: (id: string) => boolean;
  normalizedGroceryName: (value: string) => string;
}) {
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
  const planSteps = (plan: Input) => [
    ...created(plan),
    ...(plan.barcode ? (["barcode"] as const) : []),
    "stock_add" as const,
  ];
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
