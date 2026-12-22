import { z } from "zod";
import { ApiError, api } from "./api.ts";
import { maxPhotoBytes, photoToSend } from "./photo-api.ts";

export const scanReportPath = "/api/photo/body-scan";

/** Every field of the form, in report order, with whether save_body_scan needs it. */
export const scanFields = [
  ["day", "Scan date", true],
  ["method", "Method", true],
  ["total_mass_kg", "Total mass (kg)", true],
  ["body_fat_pct", "Body fat (%)", true],
  ["fat_mass_kg", "Fat mass (kg)", true],
  ["lean_mass_kg", "Lean mass (kg)", true],
  ["bone_mineral_kg", "Bone mineral (kg)", true],
  ["arms_fat_pct", "Arms fat (%)", false],
  ["arms_lean_kg", "Arms lean (kg)", false],
  ["legs_fat_pct", "Legs fat (%)", false],
  ["legs_lean_kg", "Legs lean (kg)", false],
  ["trunk_fat_pct", "Trunk fat (%)", false],
  ["trunk_lean_kg", "Trunk lean (kg)", false],
  ["android_fat_pct", "Android fat (%)", false],
  ["android_lean_kg", "Android lean (kg)", false],
  ["gynoid_fat_pct", "Gynoid fat (%)", false],
  ["gynoid_lean_kg", "Gynoid lean (kg)", false],
  ["bone_density_g_cm2", "Bone density (g/cm²)", false],
  ["t_score", "T-score", false],
] as const;
export type ScanKey = (typeof scanFields)[number][0];

const resultSchema = z.object({
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  out_of_range: z.array(z.string()),
});

export type ScanDraft = {
  values: Record<ScanKey, string>;
  /** Fields the report did not print, and printed ones that were not usable. */
  missing: ScanKey[];
  refused: ScanKey[];
};

export function scanDraft(result: unknown): ScanDraft {
  const { fields, out_of_range } = resultSchema.parse(result);
  const keys = scanFields.map(([key]) => key);
  const refused = keys.filter((key) => out_of_range.includes(key));
  return {
    values: Object.fromEntries(
      keys.map((key) => [key, String(fields[key] ?? "")]),
    ) as Record<ScanKey, string>,
    missing: keys.filter(
      (key) => (fields[key] ?? null) === null && !refused.includes(key),
    ),
    refused,
  };
}

export const editScan = (
  draft: ScanDraft,
  key: ScanKey,
  value: string,
): ScanDraft => ({
  values: { ...draft.values, [key]: value },
  missing: draft.missing.filter((other) => other !== key),
  refused: draft.refused.filter((other) => other !== key),
});

export function futureDay(day: string) {
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return day > today.toISOString().slice(0, 10);
}

/** The save_body_scan input, or null while a required field is empty. */
export function scanBody({ values }: ScanDraft) {
  if (
    scanFields.some(([key, , required]) => required && !values[key].trim()) ||
    futureDay(values.day)
  )
    return null;
  return Object.fromEntries(
    scanFields.flatMap(([key]) => {
      const text = values[key].trim();
      if (!text) return [];
      return [
        [key, key === "day" || key === "method" ? text : Number(text)] as const,
      ];
    }),
  );
}

export async function readScanReport(file: File) {
  const pdf = file.type === "application/pdf";
  if (pdf && file.size > maxPhotoBytes)
    throw new ApiError(413, "body_too_large");
  const body = pdf ? file : await photoToSend(file);
  return scanDraft(
    await api(scanReportPath, {
      method: "POST",
      headers: { "Content-Type": body.type },
      body,
    }),
  );
}

export const saveScan = (body: NonNullable<ReturnType<typeof scanBody>>) =>
  api("/api/body-scans", { method: "POST", body: JSON.stringify(body) });

const readMessages: Record<string, string> = {
  body_too_large: "File too large",
  unsupported_media_type: "Use a PDF, JPEG, PNG or WebP",
  vision_rate_limited: "Try again in a minute",
};
export const readMessage = (error: unknown) =>
  (error instanceof ApiError && readMessages[error.code ?? ""]) ||
  "Couldn’t read the report";

export const saveMessage = (error: unknown) =>
  error instanceof ApiError && error.code === "scan_exists"
    ? "A scan for that date is already saved"
    : error instanceof ApiError && error.status === 400
      ? "Check the details"
      : "Couldn’t save. Try again.";
