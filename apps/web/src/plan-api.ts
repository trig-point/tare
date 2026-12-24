import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { api, liveRefresh } from "./api.ts";
import { eatingOutOverride, foodChoiceFields } from "./eating-out-fields.ts";
import { rememberFoodChoiceTags } from "./food-choice-tags.ts";

const nutrientBudget = z.object({
  known_subtotal: z.number(),
  complete: z.boolean(),
  budget: z.number().nullable(),
  remaining: z.number().nullable(),
});

export const plannedItemSchema = z.object({
  id: z.number().int().positive(),
  revision: z.number().int().positive(),
  state: z.enum(["planned", "eaten", "skipped"]),
  ...foodChoiceFields,
  position: z.number().int().nonnegative(),
  reference: z.object({
    kind: z.enum(["food", "meal"]).optional(),
    id: z.number().int().positive().optional(),
    name: z.string(),
  }),
  servings: z.number().positive().nullable(),
  nutrition: z.object({ status: z.enum(["known", "pending", "unknown"]) }),
});
export const planSchema = z.object({
  day: z.string(),
  template: z
    .object({ id: z.number().int().positive(), name: z.string() })
    .nullable(),
  slots: z.array(
    z.object({
      position: z.number().int().nonnegative(),
      name: z.string(),
      share_bp: z.number().int().positive(),
    }),
  ),
  budgets: z.object({
    status: z.enum(["ready", "no_day_type", "needs_profile", "needs_weigh_in"]),
    slots: z.array(
      z.object({
        position: z.number().int().nonnegative(),
        ended: z.boolean(),
        kcal: nutrientBudget,
        protein_g: nutrientBudget,
      }),
    ),
  }),
  planned_items: z.array(plannedItemSchema),
  suggested_shares: z
    .array(
      z.object({ position: z.number().int().nonnegative(), share: z.number() }),
    )
    .nullable(),
});
export type Plan = z.infer<typeof planSchema>;
export type PlannedItem = z.infer<typeof plannedItemSchema>;
export type ItemAction = "ate" | "ate_three_quarters" | "skip";

export const planKey = (person: number) => ["plan", person] as const;

export async function readPlan(signal: AbortSignal) {
  return planSchema.parse(await api("/api/plan", { signal }));
}
export const planQuery = (person: number) => ({
  queryKey: planKey(person),
  queryFn: async ({
    client,
    signal,
  }: {
    client: QueryClient;
    signal: AbortSignal;
  }) => {
    const plan = await readPlan(signal);
    rememberFoodChoiceTags(client, person, plan.planned_items);
    return plan;
  },
  ...liveRefresh,
});

export async function actOnItem(
  item: PlannedItem,
  action: ItemAction,
  checked?: boolean,
) {
  const eating_out =
    action === "skip" ? undefined : eatingOutOverride(item, checked);
  return z
    .object({
      item: z.object({
        id: z.literal(item.id),
        state: z.enum(["eaten", "skipped"]),
      }),
    })
    .parse(
      await api("/api/plan/items/action", {
        method: "POST",
        body: JSON.stringify({
          item_id: item.id,
          revision: item.revision,
          action,
          ...(eating_out === undefined ? {} : { eating_out }),
          mutation_id: crypto.randomUUID(),
        }),
      }),
    );
}

export async function acceptShares(
  plan: Plan,
  shares: NonNullable<Plan["suggested_shares"]>,
) {
  if (!plan.template) throw new Error("No template to update");
  await api("/api/plan/shares", {
    method: "POST",
    body: JSON.stringify({ template_id: plan.template.id, shares }),
  });
}

const planSettingsBody = z.object({
  settings: z.object({
    overage_cap_cents: z.number().int(),
    weather_extra_cents: z.number().int(),
    tip_ranges: z.array(
      z.object({
        up_to_miles: z.number().nullable(),
        tip_cents: z.number().int(),
      }),
    ),
  }),
});
export type LunchOrderSettings = z.infer<typeof planSettingsBody>["settings"];
export const planSettingsKey = (person: number) =>
  ["plan", person, "settings"] as const;

export async function readPlanSettings(signal: AbortSignal) {
  return planSettingsBody.parse(await api("/api/plan/settings", { signal }))
    .settings;
}
export async function savePlanSettings(changes: Partial<LunchOrderSettings>) {
  return planSettingsBody.parse(
    await api("/api/plan/settings", {
      method: "POST",
      body: JSON.stringify(changes),
    }),
  ).settings;
}
