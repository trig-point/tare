import { kilogramsPerPound } from "@tare/nutrition";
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
  lb: kilogramsPerPound,
  lbs: kilogramsPerPound,
};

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

// An adult's total mass; anything outside it is a misread scale or unit.
const totalMassKg = { min: 20, max: 400 };
const minLeanKg = 15;
const minPartKg = 0.5;

// Percent of lean mass. Each top is under 2.2 times its bottom, so swapping
// kg and lb either way takes any value inside the band out of it.
const leanShares = [
  ["bone_mineral_kg", 3.2, 7],
  ["arms_lean_kg", 7, 15],
  ["legs_lean_kg", 22, 48],
  ["trunk_lean_kg", 33, 72],
  ["android_lean_kg", 4.7, 10.3],
  ["gynoid_lean_kg", 10.3, 22.5],
] as const;

type Read = Partial<Record<ReportField, string | number>>;

/** Numbers that are each in range but cannot all come from one report. */
function inconsistent(read: Read) {
  const flagged = new Set<ReportField>();
  const amount = (name: ReportField) => read[name] as number | undefined;
  const flag = (...fields: ReportField[]) => {
    for (const name of fields) if (read[name] !== undefined) flagged.add(name);
  };
  let total = amount("total_mass_kg");
  if (
    total !== undefined &&
    (total < totalMassKg.min || total > totalMassKg.max)
  ) {
    flag("total_mass_kg");
    total = undefined;
  }
  const fat = amount("fat_mass_kg");
  const lean = amount("lean_mass_kg");
  const bone = amount("bone_mineral_kg");
  const percent = amount("body_fat_pct");

  let sumPassed: boolean | undefined;
  if (total !== undefined && fat !== undefined && lean !== undefined) {
    const share = (fat + lean) / total;
    // Reports differ on whether lean mass includes bone.
    sumPassed =
      bone === undefined
        ? share >= 0.94 && share <= 1.01
        : Math.abs(share - 1) <= 0.01 ||
          Math.abs(share + bone / total - 1) <= 0.01;
    if (!sumPassed)
      flag("total_mass_kg", "fat_mass_kg", "lean_mass_kg", "bone_mineral_kg");
  }
  // Some reports take the percent of the total without bone.
  if (
    total !== undefined &&
    fat !== undefined &&
    percent !== undefined &&
    (percent < (100 * fat) / total - 1 ||
      percent > (100 * fat) / (0.95 * total) + 1)
  ) {
    flag("body_fat_pct", "fat_mass_kg");
    if (!sumPassed) flag("total_mass_kg");
  }

  const unsummed = sumPassed === undefined;
  if (unsummed && lean !== undefined && lean < minLeanKg) flag("lean_mass_kg");
  if (lean !== undefined && !flagged.has("lean_mass_kg"))
    for (const [name, low, high] of leanShares) {
      const part = amount(name);
      if (part === undefined) continue;
      const share = (100 * part) / lean;
      if (share >= low && share <= high) continue;
      flag(name);
      // With no sum to vouch for lean, the wrong number may be lean itself.
      if (unsummed) flag("lean_mass_kg");
    }

  const cap = flagged.has("total_mass_kg") ? undefined : total;
  for (const name of names) {
    if (!isMass(name) || name === "total_mass_kg") continue;
    const part = amount(name);
    if (
      part !== undefined &&
      (part < minPartKg || part > (cap ?? totalMassKg.max))
    )
      flag(name);
  }
  return flagged;
}

function parseScan(value: unknown) {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success) return { status: "vision_invalid_response" } as const;
  const read: Read = {};
  const unreadable = new Set<ReportField>();
  for (const name of names) {
    const printed = parsed.data[name] ?? null;
    if (printed === null) continue;
    const result = reportFields[name].safeParse(
      isMass(name) ? toKilograms(printed) : printed,
    );
    if (result.success && result.data !== null) read[name] = result.data;
    else unreadable.add(name);
  }
  const flagged = inconsistent(read);
  const refused = (name: ReportField) =>
    unreadable.has(name) || flagged.has(name);
  const fields = Object.fromEntries(
    names.map((name) => [name, refused(name) ? null : (read[name] ?? null)]),
  ) as Record<ReportField, string | number | null>;
  const outOfRange = names.filter(refused);
  return { status: "ok", fields, out_of_range: outOfRange } as const;
}

export const scanCall = {
  prompt: [
    "Read this body composition scan report and copy only values it prints.",
    "Leave out every field the report does not print. Never estimate, add, subtract or derive a value from other values.",
    'day is the scan date as YYYY-MM-DD. method is "dexa" only when the report says it is a DEXA or DXA scan.',
    'Copy each mass (names ending in _kg) as the printed number and its printed unit, kg, g or lb, for example "20150 g". Use a period for decimals and no thousands separators. Do not convert units.',
    "A unit may be printed only once, in the column heading; copy it to each mass under that heading.",
    "Fields ending in _pct are percentages. arms and legs are both sides together. t_score is the total body T-score.",
  ].join(" "),
  schema: format,
  outputCap: 4096,
  extraction: true,
  parse: parseScan,
} as const;
