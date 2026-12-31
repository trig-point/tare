import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import type { Session } from "./api.ts";
import { api, liveRefresh } from "./api.ts";
import { type BodyUnits, weightToKg } from "./body-units.ts";
import { foodChoiceFields } from "./eating-out-fields.ts";
import { todayFoods, usualFoodsQuery } from "./food-api.ts";
import { rememberFoodChoiceTags } from "./food-choice-tags.ts";
import { goalsKey } from "./goals-api.ts";
import type { OutboxReplay, QueueSnapshot } from "./outbox-replay.ts";
import { planKey } from "./plan-api.ts";
import { rangeText } from "./range-text.ts";

const nutrient = z.number().nonnegative().nullable();
const total = z.object({
  total: nutrient,
  complete: z.boolean(),
  known_subtotal: z.number(),
});
export const nutrients = [
  "kcal",
  "protein_g",
  "carbs_g",
  "fat_g",
  "fiber_g",
] as const;
export const nutrientLabels = {
  kcal: "Calories",
  protein_g: "Protein (g)",
  carbs_g: "Carbs (g)",
  fat_g: "Fat (g)",
  fiber_g: "Fiber (g)",
};
export const intakeSchema = z.object({
  id: z.number().int().positive(),
  client_id: z.string(),
  meal_client_id: z.string().optional(),
  name: z.string().nullable(),
  food_id: z.number().nullable(),
  source_food_id: z.number().nullable(),
  servings: z.number().nullable(),
  eaten_at: z.string(),
  provenance: z.enum(["verified", "label", "estimated"]),
  source: z.string().nullable(),
  eating_out: z
    .union([z.literal(0), z.literal(1)])
    .optional()
    .transform((value) => value === 1),
  can_tag_eating_out: z.boolean().optional(),
  food_choice: z.object(foodChoiceFields).optional(),
  kcal_basis: z.enum(["legacy", "menu", "label", "other"]).optional(),
  kcal_low: nutrient,
  kcal_high: nutrient,
  kcal: nutrient,
  protein_g: nutrient,
  carbs_g: nutrient,
  fat_g: nutrient,
  fiber_g: nutrient,
});
export const weightSchema = z.object({
  id: z.number().int().positive(),
  client_id: z.string(),
  weight_kg: z.number().positive(),
  body_fat_pct: z.number().nullable(),
  measured_at: z.string(),
  source: z.string().nullable(),
});
export type Weight = z.infer<typeof weightSchema>;
const adaptive = z.object({ status: z.enum(["eligible", "learning"]) });
const bonusSchema = z.object({
  status: z.enum(["ready", "waiting", "no_source"]),
  kcal: z.number().int(),
  capped: z.boolean(),
  mode: z.enum(["same-day", "next-day"]),
  day: z.string(),
  source: z.string().nullable(),
  burn_kcal: z.number().nullable(),
  average_kcal: z.number().nullable(),
  last_synced_at: z.string().nullable(),
});
export type Bonus = z.infer<typeof bonusSchema>;
export const targetSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    kcal: z.number(),
    base_kcal: z.number(),
    bonus: bonusSchema,
    protein_g: z.number(),
    protein_low_g: z.number().nullable(),
    lean_scan_day: z.string().nullable(),
    basis: z.enum(["weekly_adaptive", "weekly_formula", "live_formula"]),
    adaptive,
  }),
  z.object({ status: z.enum(["needs_profile", "needs_weigh_in"]), adaptive }),
]);
export const todaySchema = z.object({
  day: z.string(),
  timezone: z.string(),
  holiday: z.boolean(),
  entries: z.array(intakeSchema),
  kcal_range: z.object({ low: z.number(), high: z.number() }).nullable(),
  rough_day_kcal: z.number().nullable(),
  food_suggestions: z.array(
    z.object({
      food_id: z.number().int().positive(),
      source_food_id: z.number().int().positive().nullable(),
      client_id: z.string(),
      name: z.string(),
      kcal: z.number().nullable(),
      protein_g: z.number().nullable(),
    }),
  ),
  weights: z.array(weightSchema),
  totals: z.object({
    kcal: total,
    protein_g: total,
    carbs_g: total,
    fat_g: total,
    fiber_g: total,
  }),
  target: targetSchema,
  target_notice: z
    .object({
      id: z.number().int().positive(),
      old_kcal: z.number(),
      old_protein_g: z.number(),
      new_kcal: z.number(),
      new_protein_g: z.number(),
    })
    .nullable(),
  remaining: z.object({
    kcal: z.number().nullable(),
    protein_g: z.number().nullable(),
  }),
});
export type TodayData = z.infer<typeof todaySchema>;
export type Intake = z.infer<typeof intakeSchema>;
export const todayKey = (person: number) => ["today", person] as const;
export async function readToday(signal: AbortSignal) {
  return todaySchema.parse(await api("/api/today", { signal }));
}
export const todayQuery = (person: number) => ({
  queryKey: todayKey(person),
  queryFn: async ({
    client,
    signal,
  }: {
    client: QueryClient;
    signal: AbortSignal;
  }) => {
    const today = await readToday(signal);
    rememberFoodChoiceTags(client, person, todayFoods(today.entries));
    return today;
  },
  ...liveRefresh,
});
export function totalText(value: z.infer<typeof total>) {
  return value.complete && value.total !== null
    ? displayNumber(value.total)
    : `${displayNumber(value.known_subtotal)} + Incomplete`;
}
export async function dismissTargetNotice(id: number) {
  z.object({ id: z.literal(id) }).parse(
    await api("/api/target-notice/dismiss", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  );
}
export async function changeIntake(
  id: number,
  changes?: Record<string, unknown>,
) {
  const response = await api(
    `/api/intake/${id}`,
    changes
      ? { method: "PATCH", body: JSON.stringify(changes) }
      : { method: "DELETE" },
  );
  if (changes) z.object({ entry: intakeSchema }).parse(response);
  else
    z.object({ deleted: z.literal(true), id: z.literal(id) }).parse(response);
}

export async function changeWeight(
  id: number,
  changes?: Record<string, unknown>,
) {
  const response = await api(
    `/api/weights/${id}`,
    changes
      ? { method: "PATCH", body: JSON.stringify(changes) }
      : { method: "DELETE" },
  );
  if (changes) z.object({ entry: weightSchema }).parse(response);
  else
    z.object({ deleted: z.literal(true), id: z.literal(id) }).parse(response);
}

export async function enqueueWeight(
  replay: OutboxReplay,
  person: Session["user"],
  weight: string,
  note = "",
  units: BodyUnits = "metric",
) {
  const value = weightToKg(Number(weight), units);
  if (!weight.trim() || !Number.isFinite(value) || value <= 0)
    throw new Error("Invalid weight");
  await replay.enqueue(
    "weight",
    {
      weight_kg: value,
      measured_at: new Date().toISOString(),
      ...(note.trim() ? { note: note.trim() } : {}),
    },
    person,
  );
}

export function settledSince(
  previousPending: Set<string>,
  snapshot: QueueSnapshot,
  personId: number,
) {
  if (snapshot.type !== "ready")
    return { pending: previousPending, settled: false };
  const pending = new Set(
    snapshot.records
      .filter(
        (entry) => entry.person_id === personId && entry.state === "pending",
      )
      .map((entry) => entry.client_id),
  );
  return {
    pending,
    settled: [...previousPending].some((clientId) => !pending.has(clientId)),
  };
}
export function intakeChanges(
  entry: Intake,
  values: Record<string, string>,
  eatingOut?: boolean,
  postedMenu?: boolean,
) {
  const changes: Record<string, unknown> = {};
  for (const key of nutrients) {
    const value = values[key] === "" ? null : Number(values[key]);
    if (value !== entry[key]) changes[key] = value;
  }
  if (
    postedMenu !== undefined &&
    (postedMenu !== (entry.kcal_basis === "menu") ||
      (postedMenu && "kcal" in changes))
  ) {
    changes.kcal = Number(values.kcal);
    changes.kcal_basis = postedMenu ? "menu" : "other";
  }
  const tag = intakeTagChanges(entry, eatingOut);
  if (Object.keys(changes).length === 0) return tag;
  if (entry.provenance === "label")
    Object.assign(changes, { provenance: "label", source: entry.source });
  const kcal = changes.kcal;
  if (
    typeof kcal === "number" &&
    ((entry.kcal_low !== null && kcal < entry.kcal_low) ||
      (entry.kcal_high !== null && kcal > entry.kcal_high))
  )
    Object.assign(changes, { kcal_low: null, kcal_high: null });
  return { ...changes, ...tag };
}

export function intakeTagChanges(
  entry: Intake,
  eatingOut: boolean | undefined,
) {
  return eatingOut !== undefined && eatingOut !== entry.eating_out
    ? { eating_out: eatingOut }
    : {};
}

export function bonusLines(base: number, bonus: Bonus, timezone: string) {
  const credited = bonus.mode === "same-day" ? "today's" : "yesterday's";
  if (bonus.status === "no_source")
    return ["Activity bonus after 14 days of tracker data."];
  if (bonus.status === "waiting")
    return [`Activity: waiting for ${credited} data.`];
  const activity =
    bonus.mode === "same-day" ? "activity" : "yesterday's activity";
  const extra = bonus.kcal
    ? ` +${displayNumber(bonus.kcal)} from ${activity}${bonus.capped ? " (capped)" : ""}.`
    : "";
  const synced = bonus.last_synced_at
    ? `, synced ${new Date(bonus.last_synced_at).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: timezone,
      })}`
    : "";
  return [
    `Base ${displayNumber(base)}.${extra}`,
    `${bonus.source === "oura" ? "Oura" : bonus.source} ${displayNumber(bonus.burn_kcal ?? 0)} kcal${synced}`,
  ];
}
export function displayNumber(value: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
    value,
  );
}
export function kcalRangeText(low: number | null, high: number | null) {
  const text = rangeText(low, high, displayNumber);
  return text && `${text} kcal`;
}
export function sourceName(source: string) {
  return source === "usda"
    ? "USDA"
    : source === "off"
      ? "Open Food Facts"
      : source;
}

export const scheduledWorkoutKey = (person: number) =>
  ["scheduled-workout", person] as const;

export async function refreshToday(client: QueryClient, personId: number) {
  const queryKeys = [
    todayKey(personId),
    planKey(personId),
    ["signals", personId],
    scheduledWorkoutKey(personId),
    usualFoodsQuery(personId).queryKey,
    goalsKey(personId),
  ];
  // An in-flight first read is reused by invalidation, so cancel it first.
  await Promise.all(
    queryKeys.map((queryKey) => client.cancelQueries({ queryKey })),
  );
  await Promise.all(
    queryKeys.map((queryKey) => client.invalidateQueries({ queryKey })),
  );
}
