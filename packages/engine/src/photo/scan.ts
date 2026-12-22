import { z } from "zod";
import { scanFields } from "../trend/body-scans.ts";

// The note is the person's own; a report prints none.
const { note: _note, ...reportFields } = scanFields;
type ReportField = keyof typeof reportFields;
const names = Object.keys(reportFields) as ReportField[];

const isText = (name: ReportField) => name === "day" || name === "method";
const isMass = (name: ReportField) => /_kg$/.test(name);

// Optional, not nullable: Anthropic refuses a schema with more than 16 union types.
const format = {
  type: "object",
  properties: Object.fromEntries(
    names.map((name) => [
      name,
      { type: isText(name) || isMass(name) ? "string" : "number" },
    ]),
  ),
  required: [],
  additionalProperties: false,
};

const kilograms: Record<string, number> = {
  kg: 1,
  g: 0.001,
  lb: 0.45359237,
  lbs: 0.45359237,
};

// An adult's total mass; anything outside it is a misread scale or unit.
const totalMassKg = { min: 20, max: 400 };

/** A printed mass such as "20150 g", in kg; anything without a known unit is refused. */
function toKilograms(printed: unknown) {
  if (typeof printed !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(kg|g|lbs?)$/i.exec(printed.trim());
  if (!match) return undefined;
  // "20.150 g" is a thousands separator read as a decimal point.
  if (/^\d+\.\d{3}\s*g$/i.test(printed.trim())) return undefined;
  const factor = kilograms[String(match[2]).toLowerCase()] ?? Number.NaN;
  return Math.round(Number(match[1]) * factor * 1000) / 1000;
}

function parseScan(value: unknown) {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success) return { status: "vision_invalid_response" } as const;
  const outOfRange: ReportField[] = [];
  const printedTotal = reportFields.total_mass_kg.safeParse(
    toKilograms(parsed.data.total_mass_kg),
  ).data;
  const total =
    printedTotal !== undefined &&
    printedTotal >= totalMassKg.min &&
    printedTotal <= totalMassKg.max
      ? printedTotal
      : undefined;
  const plausible = (name: ReportField, value: unknown) =>
    !isMass(name) ||
    (name === "total_mass_kg"
      ? value === total
      : Number(value) <= (total ?? totalMassKg.max));
  const fields = Object.fromEntries(
    names.map((name) => {
      const printed = parsed.data[name] ?? null;
      if (printed === null) return [name, null];
      const result = reportFields[name].safeParse(
        isMass(name) ? toKilograms(printed) : printed,
      );
      if (result.success && plausible(name, result.data))
        return [name, result.data];
      outOfRange.push(name);
      return [name, null];
    }),
  ) as Record<ReportField, string | number | null>;
  return { status: "ok", fields, out_of_range: outOfRange } as const;
}

export const scanCall = {
  prompt: [
    "Read this body composition scan report and copy only values it prints.",
    "Leave out every field the report does not print. Never estimate, add, subtract or derive a value from other values.",
    'day is the scan date as YYYY-MM-DD. method is "dexa" only when the report says it is a DEXA or DXA scan.',
    'Copy each mass (names ending in _kg) as the printed number and its printed unit, kg, g or lb, for example "20150 g". Use a period for decimals and no thousands separators. Do not convert units.',
    "Fields ending in _pct are percentages. arms and legs are both sides together. t_score is the total body T-score.",
  ].join(" "),
  schema: format,
  outputCap: 4096,
  extraction: true,
  parse: parseScan,
} as const;
