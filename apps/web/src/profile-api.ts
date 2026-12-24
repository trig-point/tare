import type { AlignedData } from "uplot";
import { z } from "zod";
import { api } from "./api.ts";
import { type BodyUnits, weightFromKg } from "./body-units.ts";

export const activityLevels = {
  sedentary: "Sedentary",
  light: "Light",
  moderate: "Moderate",
  active: "Active",
  very_active: "Very active",
} as const;
export const profileSchema = z.object({
  height_cm: z.number(),
  birth_date: z.string(),
  sex: z.enum(["male", "female"]),
  activity_level: z.enum(
    Object.keys(activityLevels) as [keyof typeof activityLevels],
  ),
  goal_rate_kg_week: z.number(),
  protein_factor: z.number(),
});
export type Profile = z.infer<typeof profileSchema>;
export type ProfileValues = Record<keyof Profile, string>;

const unitsSchema = z.object({ units: z.enum(["metric", "imperial"]) });
export const bodyUnitsKey = (person: number) => ["body-units", person] as const;
export async function readBodyUnits(signal: AbortSignal) {
  return unitsSchema.parse(await api("/api/profile/units", { signal })).units;
}
export async function saveBodyUnits(units: BodyUnits, signal?: AbortSignal) {
  return unitsSchema.parse(
    await api("/api/profile/units", {
      method: "POST",
      body: JSON.stringify({ units }),
      signal,
    }),
  ).units;
}

const unitsStorageKey = (person: number) => `tare:body-units:${person}`;

export function cachedBodyUnits(person: number): BodyUnits {
  try {
    return localStorage.getItem(unitsStorageKey(person)) === "imperial"
      ? "imperial"
      : "metric";
  } catch {
    return "metric";
  }
}

export function cacheBodyUnits(person: number, units: BodyUnits) {
  try {
    localStorage.setItem(unitsStorageKey(person), units);
  } catch {
    return;
  }
}

const workoutColorSchema = z.object({
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/)
    .nullable(),
});
export const workoutColorKey = (person: number) =>
  ["workout-color", person] as const;
export async function readWorkoutColor(person: number, signal: AbortSignal) {
  return workoutColorSchema.parse(
    await api("/api/profile/workout-color", {
      headers: { "X-Tare-Person": String(person) },
      signal,
    }),
  ).color;
}
export async function saveWorkoutColor(person: number, color: string | null) {
  return workoutColorSchema.parse(
    await api("/api/profile/workout-color", {
      method: "POST",
      headers: { "X-Tare-Person": String(person) },
      body: JSON.stringify({ color }),
    }),
  ).color;
}

const colorStorageKey = (person: number) => `tare:workout-color:${person}`;

export function cachedWorkoutColor(person: number): string | null {
  try {
    return workoutColorSchema.parse({
      color: localStorage.getItem(colorStorageKey(person)),
    }).color;
  } catch {
    return null;
  }
}

export function cacheWorkoutColor(person: number, color: string | null) {
  try {
    if (color === null) localStorage.removeItem(colorStorageKey(person));
    else localStorage.setItem(colorStorageKey(person), color);
  } catch {
    return;
  }
}

const darkestInk = "#180e08";
const lightestInk = "#f7f3ec";

/** WCAG relative luminance of a six-digit hex color. */
function luminance(color: string) {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

const contrast = (first: string, second: string) => {
  const [low = 0, high = 0] = [luminance(first), luminance(second)].sort(
    (left, right) => left - right,
  );
  return (high + 0.05) / (low + 0.05);
};

export const inkOn = (color: string) =>
  contrast(color, darkestInk) >= contrast(color, lightestInk)
    ? darkestInk
    : lightestInk;

/** Marks the root with the chosen color; null leaves the workout theme's own orange. */
export function applyWorkoutColor(root: HTMLElement, color: string | null) {
  if (color === null) {
    delete root.dataset.workoutColor;
    root.style.removeProperty("--workout-accent");
    root.style.removeProperty("--workout-on-accent");
  } else {
    root.dataset.workoutColor = color;
    root.style.setProperty("--workout-accent", color);
    root.style.setProperty("--workout-on-accent", inkOn(color));
  }
}

export const profileKey = (person: number) => ["profile", person] as const;
export async function readProfile(signal: AbortSignal) {
  return z
    .object({ profile: profileSchema.nullable() })
    .parse(await api("/api/profile", { signal })).profile;
}
export function profileValues(profile: Profile | null): ProfileValues {
  return {
    height_cm: profile ? String(profile.height_cm) : "",
    birth_date: profile?.birth_date ?? "",
    sex: profile?.sex ?? "",
    activity_level: profile?.activity_level ?? "moderate",
    goal_rate_kg_week: profile ? String(profile.goal_rate_kg_week) : "0",
    protein_factor: profile ? String(profile.protein_factor) : "1.6",
  };
}
export async function saveProfile(
  values: Partial<ProfileValues>,
  method: "POST" | "PATCH" = "POST",
) {
  const schema = method === "PATCH" ? profileSchema.partial() : profileSchema;
  const input = schema.parse({
    ...values,
    height_cm:
      values.height_cm === undefined ? undefined : Number(values.height_cm),
    goal_rate_kg_week:
      values.goal_rate_kg_week === undefined
        ? undefined
        : Number(values.goal_rate_kg_week),
    protein_factor:
      values.protein_factor === undefined
        ? undefined
        : Number(values.protein_factor),
  });
  return z.object({ profile: profileSchema }).parse(
    await api("/api/profile", {
      method,
      body: JSON.stringify(input),
    }),
  ).profile;
}

const historySchema = z.object({
  readings: z.array(
    z.object({
      id: z.number(),
      day: z.string(),
      weight_kg: z.number(),
      note: z.string().nullable(),
    }),
  ),
  days: z.array(
    z.object({
      day: z.string(),
      reading_kg: z.number().nullable(),
      trend_kg: z.number(),
    }),
  ),
});
export type WeightHistory = z.infer<typeof historySchema>;
// Under the today key so every refresh of today after a weight change also refreshes the chart.
export const historyKey = (person: number) =>
  ["today", person, "weight-history"] as const;
export async function readHistory(signal: AbortSignal) {
  return historySchema.parse(await api("/api/weights/history", { signal }));
}
export function chartData(
  history: Pick<WeightHistory, "days">,
  units: BodyUnits = "metric",
): AlignedData {
  return [
    history.days.map((entry) => Date.parse(`${entry.day}T12:00:00Z`) / 1000),
    history.days.map((entry) =>
      entry.reading_kg === null ? null : weightFromKg(entry.reading_kg, units),
    ),
    history.days.map((entry) => weightFromKg(entry.trend_kg, units)),
  ];
}
