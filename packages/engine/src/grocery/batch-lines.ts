import { hash } from "node:crypto";
import { fromStoredNutrition, servingsFor } from "@tare/nutrition";
import { z } from "zod";
import { ownedFoodInput } from "../foods/create.ts";
import { numbersFrom } from "../logging/schemas.ts";
import type { ReadBindingTokenResult } from "../queries/grocery/read-binding-token.ts";
import type { SelectFoodResult } from "../queries/select-food.ts";
import { groceryBarcode } from "./barcode.ts";
import type { Draft, DraftSource } from "./batch-draft.ts";
import { touches } from "./flow.ts";
import {
  groceryInput,
  normalizedGroceryName as normalized,
} from "./proposal.ts";

const { unit, location, product } = groceryInput.shape;
const id = groceryInput.shape.food.options[0].shape.food_id;
const unitName = z.string().trim().min(1).max(100);
export const stockIntentSchema = z.strictObject({
  unit,
  stock_unit: unitName,
  location,
  product,
  binding: z.uuid().nullable(),
});
const status = z.enum([
  "ok",
  "skipped",
  "unavailable",
  "rate_limited",
  "not_called",
]);
const boundedFood = ownedFoodInput.extend({
  name: z.string().trim().min(1).max(255),
  serving_unit: unitName,
  source: z.string().trim().min(1).max(255).nullable().optional(),
});
const sourceFood = boundedFood.extend({
  source_food_id: id,
  provenance: z.enum(["label", "verified"]),
});
export const evidenceSchema = z
  .strictObject({
    raw_name: z.string().min(1).max(255),
    candidates: z
      .array(
        z.discriminatedUnion("source", [
          z.strictObject({
            source: z.literal("off"),
            source_food_id: id,
            name: z.string().min(1).max(255),
          }),
          z.strictObject({
            source: z.literal("usda"),
            fdc_id: id,
            source_food_id: id.optional(),
            name: z.string().min(1).max(255),
          }),
        ]),
      )
      .max(40),
    lookup: z.strictObject({
      result: z.enum(["match", "ambiguous", "no_match", "needs_label"]),
      sources: z.strictObject({ usda: status, off: status }),
      rejected: z.number().int().nonnegative(),
    }),
    picked_source: sourceFood,
    label: boundedFood.omit({ source_food_id: true }).extend({
      provenance: z.literal("label"),
      text: z.string().max(1000).optional(),
    }),
    manual_nutrients: boundedFood.omit({ source_food_id: true }).extend({
      provenance: z.literal("estimated"),
    }),
    stock_confirmation: z.strictObject({
      amount: groceryInput.shape.amount,
      unit: unitName,
      unit_target: unit.optional(),
    }),
  })
  .partial();

type Line = {
  draft: Draft;
  provenance: Partial<Record<keyof Draft, DraftSource>>;
  state: string;
  restore_hold: number;
};

export function dateBlocker(draft: Draft, today: string) {
  const purchase = draft.purchased_date ?? today;
  if (purchase > today) return "future_purchase_date";
  const expiry = draft.best_before_date;
  if (expiry && expiry !== "never" && expiry < purchase)
    return "best_before_purchase";
}

/** A miss is definite only when every source answered and none dropped a matching record. */
export const definiteMiss = (
  sources: NonNullable<Draft["lookup"]>["sources"],
  rejected: number,
) => sources.usda === "ok" && sources.off === "ok" && rejected === 0;

function lookupBlocker(lookup: NonNullable<Draft["lookup"]>) {
  const { result, sources, rejected } = lookup;
  return result === "no_match" && definiteMiss(sources, rejected)
    ? "lookup_definite_miss"
    : "lookup_needs_label";
}

export const barcodeIdentity = ({ barcode, barcode_format }: Draft) =>
  barcode
    ? groceryBarcode(barcode.code, barcode_format ?? undefined).identity
    : null;

export function confirmationInputs(
  { draft, provenance }: Pick<Line, "draft" | "provenance">,
  owned: SelectFoodResult | null,
  live: ReadBindingTokenResult | null,
  pickedBasis?: {
    serving_size: number | null;
    serving_unit: string | null;
  },
) {
  const label = provenance.label === "label" ? draft.label : undefined;
  const manual =
    provenance.manual_nutrients === "browser"
      ? draft.manual_nutrients
      : undefined;
  const picked =
    provenance.picked_source === "operator_pick" &&
    (pickedBasis === undefined ||
      (pickedBasis?.serving_size === draft.picked_source?.serving_size &&
        pickedBasis?.serving_unit === draft.picked_source?.serving_unit))
      ? draft.picked_source
      : undefined;
  const food = draft.food_id ? owned : (label ?? manual ?? picked);
  const intent = draft.stock_intent;
  const bindingChanged =
    !!intent &&
    (intent.binding !== (live?.change_token ?? null) ||
      (!!live &&
        (live.status !== "valid" ||
          !("id" in intent.product) ||
          intent.product.id !== live.product_id ||
          !("id" in intent.unit) ||
          intent.unit.id !== live.stock_unit_id)));
  const barcode = barcodeIdentity(draft);
  const foodIdentity = food && [
    draft.food_id,
    food === picked ? picked.source_food_id : null,
    draft.food_id || food === picked ? null : food.name,
    food.serving_size,
    food.serving_unit,
  ];
  const scanKcalFingerprint = barcode
    ? hash("sha256", JSON.stringify([barcode]))
    : undefined;
  const kcalFingerprint = foodIdentity
    ? hash(
        "sha256",
        JSON.stringify([
          barcode,
          foodIdentity,
          ...(owned
            ? [owned.kcal]
            : label
              ? [label.kcal]
              : manual
                ? [manual.kcal]
                : []),
          food === label ? "label" : food === manual ? "manual" : null,
        ]),
      )
    : draft.food_id ||
        (draft.picked_source && provenance.picked_source === "operator_pick")
      ? undefined
      : scanKcalFingerprint;
  const overrideKcal =
    provenance.kcal === "browser" &&
    draft.kcal != null &&
    draft.kcal_fingerprint !== undefined &&
    draft.kcal_fingerprint === kcalFingerprint &&
    (!owned || draft.kcal === 0);
  const kcal = overrideKcal ? draft.kcal : food?.kcal;
  const kcalInputs = {
    kcalFingerprint,
    scanKcalFingerprint,
    overrideKcal,
    kcal,
  };
  if (!food?.serving_size || !food.serving_unit || !intent || bindingChanged)
    return { food, fingerprint: null, bindingChanged, ...kcalInputs };
  const identity = [
    ...(foodIdentity ?? []),
    barcode,
    { ...intent, location: undefined },
    live?.stock_unit_id ?? null,
  ];
  return {
    food,
    fingerprint: hash("sha256", JSON.stringify(identity)),
    bindingChanged,
    ...kcalInputs,
  };
}

export function lineReadiness(
  line: Line,
  context: {
    today: string;
    current: boolean;
    owned: SelectFoodResult | null;
    live: ReadBindingTokenResult | null;
    pickedBasis?: Parameters<typeof confirmationInputs>[3];
    conflicts: readonly string[];
    overlaps: readonly string[];
  },
) {
  const { today, current, owned, live, conflicts, overlaps } = context;
  const { draft, provenance } = line;
  const blockers = [...conflicts];
  const { food, fingerprint, bindingChanged, overrideKcal, kcal } =
    confirmationInputs(line, owned, live, context.pickedBasis);
  if (bindingChanged && (line.state === "draft" || line.state === "ready"))
    blockers.push("binding_changed");
  const ambiguous =
    !food &&
    ((draft.candidates?.length ?? 0) > 1 ||
      draft.lookup?.result === "ambiguous");
  if (!food) blockers.push("missing_food");
  if (
    !draft.food_id &&
    provenance.picked_source === "operator_pick" &&
    draft.picked_source &&
    context.pickedBasis &&
    (context.pickedBasis.serving_size !== draft.picked_source.serving_size ||
      context.pickedBasis.serving_unit !== draft.picked_source.serving_unit)
  )
    blockers.push("serving_basis_mismatch");
  if (draft.food_id && !owned) blockers.push("missing_owned_food");
  if (
    !food &&
    (draft.lookup?.result === "no_match" ||
      draft.lookup?.result === "needs_label")
  )
    blockers.push(lookupBlocker(draft.lookup));
  if (typeof kcal !== "number" || !Number.isFinite(kcal))
    blockers.push("missing_kcal");
  else if (
    kcal === 0 &&
    (overrideKcal ||
      (food?.provenance !== "label" && food?.provenance !== "verified"))
  )
    blockers.push("unverified_zero_kcal");
  const {
    amount,
    quantity_per_serving: ratio,
    stock_intent: intent,
    stock_confirmation: confirmation,
  } = draft;
  if (!amount || provenance.amount === "suggestion")
    blockers.push("amount_needs_confirmation");
  const ratioConfirmed =
    ratio &&
    fingerprint !== null &&
    provenance.quantity_per_serving === "browser" &&
    draft.ratio_fingerprint === fingerprint;
  if (!ratioConfirmed) blockers.push("serving_quantity_needs_confirmation");
  const basis =
    food?.serving_size && food.serving_unit
      ? fromStoredNutrition({
          ...food,
          ...numbersFrom(food),
          provenance: "estimated",
        }).basis
      : null;
  if (food && !basis) blockers.push("missing_serving_basis");
  if (!intent) blockers.push("missing_stock_intent");
  else if (basis && amount) {
    const conversion = servingsFor(amount, intent.stock_unit, basis);
    const countUnit =
      basis.dimension === "count" ||
      (!conversion.ok && conversion.reason === "dimension_mismatch");
    const confirmed =
      provenance.stock_confirmation === "browser" &&
      confirmation?.amount === amount &&
      provenance.amount === "browser" &&
      fingerprint !== null &&
      draft.stock_fingerprint === fingerprint;
    if (countUnit && !confirmed) blockers.push("stock_unit_needs_confirmation");
    if (!conversion.ok && !(confirmed && ratioConfirmed))
      blockers.push("unit_needs_browser_entry");
  }
  if (!draft.best_before_date) blockers.push("missing_best_before");
  const invalidDate = dateBlocker(draft, today);
  if (invalidDate) blockers.push(invalidDate);
  if (
    provenance.purchased_date === "suggestion" ||
    provenance.best_before_date === "suggestion"
  )
    blockers.push("dates_need_confirmation");
  if (overlaps.length) blockers.push("open_request_overlap");
  const lifecycle = ambiguous
    ? "ambiguous"
    : blockers.length
      ? "unresolved"
      : "ready";
  return {
    lifecycle,
    blockers,
    purchased_date: draft.purchased_date ?? today,
    eligible:
      lifecycle === "ready" &&
      current &&
      line.state === "draft" &&
      line.restore_hold === 0,
  } as const;
}

const normalizedKey = (key: string) =>
  key.startsWith("name:") ? normalized(key) : key;
const target = (value: z.output<typeof unit | typeof location>) =>
  "id" in value ? `id:${value.id}` : `name:${normalized(value.create.name)}`;

export function lineKeys(draft: Draft) {
  const intent = draft.stock_intent;
  const product =
    intent?.product ??
    (draft.grocy_product_id
      ? { id: draft.grocy_product_id }
      : draft.name
        ? { create: { name: draft.name } }
        : undefined);
  return touches({
    food: draft.food_id ? { food_id: draft.food_id } : undefined,
    product,
    barcode: draft.barcode && {
      ...draft.barcode,
      format: draft.barcode_format ?? undefined,
    },
  });
}

export function linkingConflicts(draft: Draft, others: readonly Draft[]) {
  const intent = draft.stock_intent;
  if (!intent) return [];
  const keys = new Set(lineKeys(draft).map(normalizedKey));
  const conflicts = new Set<string>();
  for (const other of others) {
    const comparison = other.stock_intent;
    if (!comparison) continue;
    if (
      "create" in intent.unit &&
      "create" in comparison.unit &&
      target(intent.unit) === target(comparison.unit) &&
      normalized(intent.unit.create.name_plural) !==
        normalized(comparison.unit.create.name_plural)
    )
      conflicts.add("created_unit_conflict");
    const shared = lineKeys(other)
      .map(normalizedKey)
      .filter((key) => keys.has(key));
    if (
      !shared.length &&
      !(intent.binding && intent.binding === comparison.binding)
    )
      continue;
    const product = target(intent.product);
    const otherProduct = target(comparison.product);
    if (product !== otherProduct) conflicts.add("product_conflict");
    if (
      target(intent.unit) !== target(comparison.unit) ||
      intent.stock_unit !== comparison.stock_unit
    )
      conflicts.add("stock_unit_conflict");
    if (
      draft.quantity_per_serving != null &&
      other.quantity_per_serving != null &&
      draft.quantity_per_serving !== other.quantity_per_serving
    )
      conflicts.add("serving_quantity_conflict");
    if (
      shared.some((key) => key.startsWith("barcode:")) &&
      draft.barcode?.amount !== other.barcode?.amount
    )
      conflicts.add("barcode_amount_conflict");
    if (
      product === otherProduct &&
      "create" in intent.product &&
      "create" in comparison.product &&
      target(intent.location) !== target(comparison.location)
    )
      conflicts.add("created_product_location_conflict");
  }
  return [...conflicts];
}

export function predecessorKeys(draft: Draft) {
  const keys = lineKeys(draft).map(normalizedKey);
  const intent = draft.stock_intent;
  if (!intent) return keys;
  if (intent.binding) keys.push(`binding:${intent.binding}`);
  if ("create" in intent.unit) keys.push(`unit:${target(intent.unit)}`);
  if ("create" in intent.location)
    keys.push(`location:${target(intent.location)}`);
  return keys;
}
