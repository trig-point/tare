import { z } from "zod";
import { api, liveRefresh } from "./api.ts";
import { plannedItemSchema } from "./plan-api.ts";

const weekState = z.enum([
  "draft",
  "submitted",
  "approved",
  "changes_requested",
]);
const totals = z.object({ kcal: z.number(), protein_g: z.number() });
const dayCheck = z.object({
  day: z.string(),
  status: z.enum(["not_judged", "free", "pass", "fail"]),
  totals: totals.nullable(),
  alternate_totals: totals.nullable(),
  reasons: z.array(z.string()),
});
const orderCheck = z.object({
  day: z.string(),
  name: z.string(),
  reason: z.string(),
});
const intent = z.object({
  id: z.number(),
  day: z.string(),
  purpose: z.string(),
  payer: z.string(),
  window: z.object({ start: z.string(), end: z.string() }),
  estimate_cents: z.number(),
  state: z.string(),
  delivery: z.enum(["work", "home"]),
});

const container = z.object({
  id: z.number(),
  number: z.number(),
  state: z.enum(["planned_prep", "fridge", "frozen", "eaten", "discarded"]),
  revision: z.number(),
  spoil_by: z.string().nullable(),
  planned_item_id: z.number().nullable(),
});
export const recipeMethodSchema = z.object({
  source_url: z.string().nullish(),
  source_name: z.string().nullish(),
  source_changes: z.string().nullish(),
  steps: z.array(z.string()).nullish(),
});
export type RecipeMethodFields = z.infer<typeof recipeMethodSchema>;
const batch = recipeMethodSchema.extend({
  id: z.number(),
  recipe_name: z.string(),
  original_size_steps: z.boolean().optional(),
  recipe_changed: z.boolean().optional(),
  slot: z.string(),
  prep_day: z.string(),
  step: z.enum(["planned", "bought", "cooked"]),
  bought: z
    .object({
      id: z.number(),
      source: z.enum(["person", "plan_order"]),
      at: z.string(),
    })
    .nullable(),
  containers: z.array(container),
  inputs: z.array(
    z.object({
      position: z.number(),
      food_name: z.string(),
      amount: z.string(),
      note: z.string().nullable(),
    }),
  ),
});

const foodPurchase = z.enum(["to_buy", "bought"]);
const purchaseRow = z.object({
  food_id: z.number().int().positive(),
  name: z.string(),
  day: z.iso.date(),
  servings: z.number().positive(),
  purchase: foodPurchase,
});

const weekViewSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("no_open_week") }),
  z.object({
    status: z.literal("open_week"),
    today: z.string(),
    week: z.object({
      start_day: z.string(),
      end_day: z.string(),
      state: weekState,
      revision: z.number(),
      closed: z.boolean(),
      change_note: z.string().nullable(),
      days: z.array(
        z.object({
          day: z.string(),
          free: z.boolean(),
          budget_use: z.string(),
          lunch: z
            .object({
              payer: z.string(),
              window: z.object({ start: z.string(), end: z.string() }),
            })
            .nullable(),
        }),
      ),
    }),
    food_purchases: z.array(purchaseRow),
    day_plans: z.array(
      z.object({
        day: z.string(),
        plan: z
          .object({
            slots: z.array(
              z.object({
                position: z.number(),
                name: z.string(),
                start_minute: z.number(),
              }),
            ),
            budgets: z.object({
              slots: z.array(
                z.object({ position: z.number(), ended: z.boolean() }),
              ),
            }),
            planned_items: z.array(
              plannedItemSchema.extend({
                proposal: z.boolean(),
                purchase: foodPurchase.nullable(),
              }),
            ),
          })
          .nullable(),
      }),
    ),
    check: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("available"),
        data: z.object({
          limits: z.object({
            protein_floor_g: z.number(),
            kcal_ceiling: z.number(),
          }),
          days: z.array(dayCheck),
          orders: z.array(orderCheck),
          pass: z.boolean(),
        }),
      }),
      z.object({ status: z.literal("unavailable") }),
    ]),
    batches: z.array(batch),
    order_intents: z.array(intent),
    approval: z.object({
      state: weekState,
      question: z.object({ id: z.number(), prompt: z.string() }).nullable(),
    }),
  }),
]);
export type WeekView = z.infer<typeof weekViewSchema>;
export type OpenWeekView = Extract<WeekView, { status: "open_week" }>;
export type OrderIntent = z.infer<typeof intent>;
export type Batch = z.infer<typeof batch>;
export type Container = z.infer<typeof container>;

/** Every cached week view for the person. */
export const weekViewsKey = (person: number) => ["week-view", person] as const;
/** An undefined start reads the week the engine picks by default. */
export const weekViewKey = (person: number, start: string | undefined) =>
  [...weekViewsKey(person), start ?? null] as const;
export const openWeeksKey = (person: number) => ["open-weeks", person] as const;

export async function readWeekView(
  start: string | undefined,
  signal: AbortSignal,
) {
  return weekViewSchema.parse(
    await api(`/api/plan/week-view${start ? `/${start}` : ""}`, { signal }),
  );
}
export const weekViewQuery = (person: number, start: string | undefined) => ({
  queryKey: weekViewKey(person, start),
  queryFn: ({ signal }: { signal: AbortSignal }) => readWeekView(start, signal),
  ...liveRefresh,
});

export async function readOpenWeeks(signal: AbortSignal) {
  return z
    .object({ weeks: z.array(z.object({ start_day: z.string() })) })
    .parse(await api("/api/plan/open-weeks", { signal })).weeks;
}
export const openWeeksQuery = (person: number) => ({
  queryKey: openWeeksKey(person),
  queryFn: ({ signal }: { signal: AbortSignal }) => readOpenWeeks(signal),
  ...liveRefresh,
});

type PurchaseRows = OpenWeekView["food_purchases"];
type PurchaseTotals = { servings: number; days: string[] };

export function groupFoodPurchases(rows: PurchaseRows) {
  const groups = new Map<
    number,
    {
      food_id: number;
      name: string;
      to_buy: PurchaseTotals;
      bought: PurchaseTotals;
    }
  >();
  for (const { food_id, name, day, servings, purchase } of rows) {
    const group = groups.get(food_id) ?? {
      food_id,
      name,
      to_buy: { servings: 0, days: [] },
      bought: { servings: 0, days: [] },
    };
    const totals = group[purchase];
    totals.servings += servings;
    if (!totals.days.includes(day)) totals.days.push(day);
    groups.set(food_id, group);
  }
  return [...groups.values()];
}
