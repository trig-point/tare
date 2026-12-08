import {
  fromStoredNutrition,
  servingsFor,
  toStoredNutrition,
} from "@tare/nutrition";
import { z } from "zod";
import type { VisionConfig } from "../config.ts";
import type { evidenceSchema } from "../grocery/batch-lines.ts";
import { nutrientFields } from "../logging/schemas.ts";
import { createVisionTransport, type ImageType } from "./vision.ts";

const name = z.string().trim().min(1).max(255);
const size = z.strictObject({
  amount: z.number().positive(),
  unit: z.string().trim().min(1).max(64),
});
const receipt = z.strictObject({
  date: z.iso.date().nullable(),
  lines: z.array(
    z.strictObject({
      name,
      quantity: z.number().positive().nullable(),
      package_size: size.nullable(),
      unit_price: z.number().nonnegative().nullable(),
    }),
  ),
});
const label = z.strictObject({
  name,
  serving: size.nullable(),
  package_size: size.nullable(),
  servings_per_package: z.number().positive().nullable(),
  basis: z.enum(["per_serving", "per_100_g", "per_100_ml"]),
  nutrients: z.strictObject({
    kcal: nutrientFields.kcal,
    protein_g: nutrientFields.protein_g,
    carbs_g: nutrientFields.carbs_g,
    fat_g: nutrientFields.fat_g,
    fiber_g: nutrientFields.fiber_g,
  }),
});

function providerSchema(schema: typeof receipt | typeof label) {
  const format = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
    override({ jsonSchema }) {
      // Providers support different validation keywords. Enforce bounds locally.
      delete jsonSchema.minLength;
      delete jsonSchema.maxLength;
      delete jsonSchema.minimum;
      delete jsonSchema.exclusiveMinimum;
      delete jsonSchema.minItems;
      delete jsonSchema.format;
      delete jsonSchema.pattern;
    },
  });
  delete format.$schema;
  return format;
}

function parseReceipt(value: unknown) {
  const parsed = receipt.safeParse(value);
  if (!parsed.success) return { status: "vision_invalid_response" } as const;
  const { lines, date } = parsed.data;
  if (!lines.length) return { status: "receipt_unreadable" } as const;
  if (lines.length > 40) return { status: "receipt_too_long" } as const;
  return {
    status: "ok",
    receipt: {
      date_suggestion: date,
      lines: lines.map((line) => ({
        name_suggestion: line.name,
        quantity_suggestion: line.quantity,
        package_size_suggestion: line.package_size,
        unit_price_suggestion: line.unit_price,
      })),
    },
  } as const;
}

function parseLabel(value: unknown) {
  const parsed = label.safeParse(value);
  if (!parsed.success) return { status: "vision_invalid_response" } as const;
  const {
    name,
    serving,
    package_size,
    servings_per_package,
    basis,
    nutrients,
  } = parsed.data;
  const unconvertible = { status: "extraction_unconvertible" } as const;
  if (!serving) return unconvertible;
  let multiplier = 1;
  if (basis !== "per_serving") {
    const ratio = servingsFor(
      serving.amount,
      serving.unit,
      basis === "per_100_g"
        ? { dimension: "mass", amount: 100, unit: "g" }
        : { dimension: "volume", amount: 100, unit: "ml" },
    );
    if (!ratio.ok) return unconvertible;
    multiplier = ratio.value;
  }
  const scale = (amount: number | null) =>
    amount === null ? null : amount * multiplier;
  const record = fromStoredNutrition({
    kcal: scale(nutrients.kcal),
    protein_g: scale(nutrients.protein_g),
    carbs_g: scale(nutrients.carbs_g),
    fat_g: scale(nutrients.fat_g),
    fiber_g: scale(nutrients.fiber_g),
    serving_size: serving.amount,
    serving_unit: serving.unit,
    provenance: "label",
  });
  const stored = toStoredNutrition({ ...record, source: "own" }, "food");
  if (!stored.ok) return unconvertible;
  const food = {
    ...stored.row,
    name,
    serving_size: serving.amount,
    serving_unit: serving.unit,
    provenance: "label",
  } satisfies NonNullable<z.output<typeof evidenceSchema>["label"]>;
  return {
    status: "ok",
    label: { food, package_size, servings_per_package },
  } as const;
}

export const receiptCall = {
  prompt:
    "Read every purchased item line on this receipt, including duplicates. Copy the printed item name, quantity, package size, unit price and receipt date (YYYY-MM-DD). Skip totals, taxes and payments. Use null for missing values. Use an empty lines array if no items are readable.",
  schema: providerSchema(receipt),
  outputCap: 8192,
  extraction: true,
  parse: parseReceipt,
} as const;

const labelCall = {
  prompt:
    "Read the product name, serving size, package size and servings per package from this nutrition label. Copy the printed nutrients in kcal and grams from one column: per serving, per 100 g or per 100 ml. Use g, kg, oz, lb, ml, l or fl_oz for mass or volume, and the printed unit for counts. Use null for missing values. Do not infer a serving or convert the printed nutrient amounts.",
  schema: providerSchema(label),
  outputCap: 4096,
  extraction: true,
  parse: parseLabel,
} as const;

export function createPhotoExtractor(
  config: VisionConfig,
  request: typeof fetch,
  unsafeEgress: (payload: string) => boolean,
) {
  const transport = createVisionTransport(config, request, unsafeEgress);
  return {
    receipt: (image: Buffer, mediaType: ImageType, signal: AbortSignal) =>
      transport(image, mediaType, signal, receiptCall),
    label: (image: Buffer, mediaType: ImageType, signal: AbortSignal) =>
      transport(image, mediaType, signal, labelCall),
  };
}
