import { z } from "zod";
import { ApiError, api } from "./api.ts";
import { clientId } from "./outbox-store.ts";

export const photoPath = "/api/photo/estimate";
export const maxPhotoBytes = 5 * 1024 * 1024;
const photoTypes = ["image/jpeg", "image/png", "image/webp"];

const grams = z.number().positive();
const nutrient = z.number().nonnegative().nullable();
const labelSchema = z.object({
  serving_size: z.number().positive(),
  serving_unit: z.string().trim().min(1),
  kcal: nutrient,
  protein_g: nutrient,
  carbs_g: nutrient,
  fat_g: nutrient,
  fiber_g: nutrient,
});
type PhotoLabel = z.infer<typeof labelSchema>;
export const labelNutrients = [
  ["kcal", "Calories"],
  ["protein_g", "Protein (g)"],
  ["carbs_g", "Carbs (g)"],
  ["fat_g", "Fat (g)"],
  ["fiber_g", "Fiber (g)"],
] as const;
type NutrientKey = (typeof labelNutrients)[number][0];
type LabelDraft = Omit<PhotoLabel, NutrientKey> & Record<NutrientKey, string>;

const food = { name: z.string(), search_query: z.string() };
const estimateSchema = z.object({
  parts: z
    .array(
      z.union([
        z.object({ ...food, packaged: z.literal(true), label: labelSchema }),
        z.object({
          ...food,
          packaged: z.boolean().optional(),
          grams,
          grams_low: grams,
          grams_high: grams,
        }),
      ]),
    )
    .min(1)
    .max(12),
});
export type EstimatedPart = z.infer<typeof estimateSchema>["parts"][number];

const candidatesSchema = z.object({
  candidates: z.array(
    z.object({
      fdc_id: z.number().int().positive(),
      name: z.string(),
      data_type: z.string(),
      brand: z.string().nullable(),
      kcal_per_100g: z.number().nonnegative().nullable(),
    }),
  ),
});
export type Candidate = z.infer<typeof candidatesSchema>["candidates"][number];

const sourceFoodSchema = z.object({
  source_food_id: z.number().int().positive(),
});
const mealSchema = z.object({
  entries: z.array(z.unknown()).min(1),
  saved_food: z.literal("name_taken").optional(),
});

export type PhotoCode =
  | "vision_no_food"
  | "vision_unavailable"
  | "vision_rate_limited"
  | "vision_failed"
  | "vision_invalid_response"
  | "body_too_large"
  | "unsupported_media_type";

export const photoMessages: Record<PhotoCode, string> = {
  vision_no_food: "No food found",
  vision_unavailable: "Photo estimates are off",
  vision_rate_limited: "Try again in a minute",
  vision_failed: "Couldn’t estimate the photo",
  vision_invalid_response: "Couldn’t estimate the photo",
  body_too_large: "Photo too large",
  unsupported_media_type: "Use a JPEG, PNG or WebP photo",
};

/** The UI line for a failed estimate, whatever the error. */
export function photoMessage(error: unknown) {
  const code = error instanceof ApiError ? error.code : undefined;
  return code !== undefined && code in photoMessages
    ? photoMessages[code as PhotoCode]
    : "Couldn’t estimate the photo";
}

/**
 * An empty POST returns vision_unavailable when no model is set and 415 when
 * one is, without calling the model.
 */
export async function probePhoto(signal?: AbortSignal) {
  try {
    await api(photoPath, { method: "POST", signal });
  } catch (error) {
    if (error instanceof ApiError && error.code === "vision_unavailable")
      return false;
    if (error instanceof ApiError && error.status === 415) return true;
    throw error;
  }
  throw new Error("Unexpected probe answer");
}

const probeStorageKey = (person: number) => `tare:photo-available:${person}`;

/** Whether the Photo tab shows; the last answer is kept so the tab row does not jump. */
export function photoProbeQuery(person: number) {
  return {
    queryKey: ["photo_probe", person] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      savePhotoProbe(person, await probePhoto(signal)),
    staleTime: 5 * 60_000,
    retry: 0,
  };
}

export function savePhotoProbe(person: number, available: boolean) {
  try {
    localStorage.setItem(probeStorageKey(person), String(available));
  } catch {
    // Blocked storage loses only the remembered answer.
  }
  return available;
}

export function savedPhotoProbe(person: number): boolean | undefined {
  try {
    const saved = localStorage.getItem(probeStorageKey(person));
    return saved === "true" ? true : saved === "false" ? false : undefined;
  } catch {
    return undefined;
  }
}

export async function estimatePhoto(image: Blob, signal?: AbortSignal) {
  return estimateSchema.parse(
    await api(photoPath, {
      method: "POST",
      headers: { "Content-Type": image.type },
      body: image,
      signal,
    }),
  ).parts;
}

export async function searchCandidates(query: string, signal?: AbortSignal) {
  return candidatesSchema.parse(
    await api("/api/lookup/candidates", {
      method: "POST",
      body: JSON.stringify({ query: query.trim(), limit: 5 }),
      signal,
    }),
  ).candidates;
}

export async function addSourceFood(fdcId: number) {
  return sourceFoodSchema.parse(
    await api("/api/lookup/source-food", {
      method: "POST",
      body: JSON.stringify({ fdc_id: fdcId }),
    }),
  ).source_food_id;
}

export type ReviewPart = {
  key: string;
  name: string;
  /** The name the current candidates were searched for. */
  searchedName: string;
  searchQuery: string;
  grams: string;
  servings: string | null;
  label: LabelDraft | null;
  low: number;
  high: number;
  pick: Candidate | null;
};

function labelDraft(label: PhotoLabel): LabelDraft {
  const text = (value: number | null) => (value === null ? "" : String(value));
  return {
    ...label,
    kcal: text(label.kcal),
    protein_g: text(label.protein_g),
    carbs_g: text(label.carbs_g),
    fat_g: text(label.fat_g),
    fiber_g: text(label.fiber_g),
  };
}

function labelNumbers(label: LabelDraft): PhotoLabel {
  const number = (text: string) => (text.trim() === "" ? null : Number(text));
  return {
    ...label,
    kcal: number(label.kcal),
    protein_g: number(label.protein_g),
    carbs_g: number(label.carbs_g),
    fat_g: number(label.fat_g),
    fiber_g: number(label.fiber_g),
  };
}

export function reviewParts(parts: EstimatedPart[]): ReviewPart[] {
  return parts.map((part) => ({
    key: clientId(crypto),
    name: part.name,
    searchedName: part.name,
    searchQuery: part.search_query,
    grams: "grams" in part ? String(part.grams) : "",
    servings: part.packaged ? "1" : null,
    label: "label" in part ? labelDraft(part.label) : null,
    low: "grams_low" in part ? part.grams_low : 0,
    high: "grams_high" in part ? part.grams_high : 0,
    pick: null,
  }));
}

/** Grams as entered, or null when the field is not a positive number. */
export function partGrams(part: ReviewPart) {
  const value = Number(part.grams);
  return part.grams.trim() && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function partIsReady(part: ReviewPart) {
  const servings = Number(part.servings ?? 1);
  if (!Number.isFinite(servings) || servings <= 0 || !part.name.trim())
    return false;
  if (part.label) {
    const label = labelNumbers(part.label);
    return (
      labelSchema.safeParse(label).success &&
      labelNutrients.some(([key]) => label[key] !== null)
    );
  }
  return part.pick !== null && partGrams(part) !== null;
}

export function canLog(parts: ReviewPart[]) {
  return parts.length > 0 && parts.every(partIsReady);
}

/** Grams as sent, with the estimate's range only while it still brackets them. */
function amounts(part: ReviewPart) {
  const weighed = Number(part.grams);
  const servings = Number(part.servings ?? 1);
  const grams = weighed * servings;
  return part.low <= weighed && weighed <= part.high
    ? {
        grams,
        grams_low: part.low * servings,
        grams_high: part.high * servings,
      }
    : { grams };
}

/** The meal's client id, kept until logged so a resend after a lost reply cannot log twice. */
export function mealId(current: string | null) {
  return current ?? clientId(crypto);
}

/** A conflict on a kept client id means an earlier send of this meal was logged. */
export function loggedEarlier(error: unknown) {
  return error instanceof ApiError && error.code === "mutation_conflict";
}

/** An estimate refused because there is no model turns the Photo tab off, as the probe would. */
export function hidesPhoto(error: unknown) {
  return error instanceof ApiError && error.code === "vision_unavailable";
}

export async function logMeal(mealId: string, parts: ReviewPart[]) {
  if (!canLog(parts)) throw new Error("Incomplete meal");
  const reviewed = await Promise.all(
    parts.map(async (part) => {
      if (part.label)
        return {
          name: part.name.trim(),
          label: labelNumbers(part.label),
          servings: Number(part.servings),
        };
      if (!part.pick) throw new Error("Missing food match");
      return {
        source_food_id: await addSourceFood(part.pick.fdc_id),
        ...amounts(part),
      };
    }),
  );
  const body = { client_id: mealId, parts: reviewed };
  const result = mealSchema.parse(
    await api("/api/intake/meal-parts", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
  return { count: result.entries.length, savedFood: result.saved_food };
}

/** The photo as sent: an accepted type under 5 MiB, otherwise a smaller JPEG. An undecodable file is rejected with 415. */
export async function photoToSend(file: Blob): Promise<Blob> {
  if (photoTypes.includes(file.type) && file.size <= maxPhotoBytes) return file;
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new ApiError(415, "unsupported_media_type");
  });
  try {
    for (const side of [2048, 1600, 1200]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const blob = await drawJpeg(
        bitmap,
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)),
      );
      if (blob.size <= maxPhotoBytes) return blob;
    }
  } finally {
    bitmap.close();
  }
  throw new ApiError(413, "body_too_large");
}

export function drawJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return Promise.reject(new Error("No canvas"));
  context.drawImage(source, 0, 0, width, height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("No image"))),
      "image/jpeg",
      0.85,
    ),
  );
}
