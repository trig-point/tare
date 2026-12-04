import { z } from "zod";
import { api, liveRefresh } from "./api.ts";

const goalDaysSchema = z.object({
  days: z.array(
    z.object({
      day: z.string(),
      goals: z.array(
        z.object({ goal: z.string(), label: z.string(), met: z.boolean() }),
      ),
    }),
  ),
});
export type GoalDay = z.infer<typeof goalDaysSchema>["days"][number];

const weeks = 26;
const shiftDay = (day: string, days: number) => {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/** Whole weeks from a Monday through today, so each grid column is one week. */
export function goalRange(today: string) {
  const weekday = (new Date(`${today}T00:00:00.000Z`).getUTCDay() + 6) % 7;
  return { from: shiftDay(today, -weekday - (weeks - 1) * 7), to: today };
}

/** Shade 0 (nothing met) to 4 (all met), and whether every applied goal was met. */
export function goalShade(day: GoalDay) {
  const met = day.goals.filter((goal) => goal.met).length;
  const applied = day.goals.length;
  const complete = applied > 0 && met === applied;
  return {
    met,
    applied,
    level: complete
      ? 4
      : met === 0
        ? 0
        : Math.min(3, Math.ceil((met / applied) * 4)),
    complete,
  };
}

export function dayName(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

const keySteps: Record<string, number> = {
  ArrowUp: -1,
  ArrowDown: 1,
  ArrowLeft: -7,
  ArrowRight: 7,
};
/** The day a grid key moves to; columns are weeks, so left and right move a week. */
export function stepDay(key: string, index: number, count: number) {
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  const step = keySteps[key];
  return step === undefined
    ? undefined
    : Math.max(0, Math.min(count - 1, index + step));
}

export const goalsKey = (person: number) => ["daily-goals", person] as const;
export const goalsQuery = (person: number, today: string) => {
  const { from, to } = goalRange(today);
  return {
    queryKey: [...goalsKey(person), from, to] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      goalDaysSchema.parse(
        await api(`/api/daily-goals/${from}/${to}`, { signal }),
      ).days,
    ...liveRefresh,
  };
};
