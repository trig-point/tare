import { z } from "zod";
import { guideClientId, type ScheduledWorkout } from "./workout-guide.ts";

const guideState = z.object({
  rest: z.number().int().nonnegative().nullable(),
  cards: z.record(z.string(), z.boolean()),
  // Optional, so state saved before the pager still parses.
  page: z.string().optional(),
  restTotal: z.number().int().nonnegative().optional(),
  // The row whose save started the rest; its round's gap counts down too.
  restRow: z.string().optional(),
});
export type GuideState = z.infer<typeof guideState>;

/** Every write of the saved state goes through here, so one change keeps the other fields. */
export function mergeGuideState(
  current: GuideState | null,
  change: Partial<GuideState>,
): GuideState {
  const next = {
    rest: null,
    ...current,
    ...change,
    cards: { ...current?.cards, ...change.cards },
  };
  // The length and the row belong to one end time, so all change together.
  if (change.rest !== undefined) {
    next.restTotal = change.restTotal;
    if (change.restRow === undefined) delete next.restRow;
    else next.restRow = change.restRow;
  }
  return next;
}

function personPrefix(person: number) {
  return `tare:workout-guide:${person}:`;
}

export function guideStateKey(person: number, workout: ScheduledWorkout) {
  return `${personPrefix(person)}${guideClientId(workout)}`;
}

export function readGuideState(key: string) {
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null) return guideState.parse(JSON.parse(saved));
  } catch {
    return null;
  }
  return null;
}

export function writeGuideState(key: string, state: GuideState | null) {
  try {
    if (state === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(state));
  } catch {
    return;
  }
}

export function clearPastGuideStates(person: number, day: string) {
  try {
    const prefix = personPrefix(person);
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix) && !key.startsWith(`${prefix}guide:${day}:`))
        localStorage.removeItem(key);
    }
  } catch {
    return;
  }
}

export function guideSearchKey(workout: ScheduledWorkout) {
  return `${workout.day}:${workout.session ?? ""}`;
}

export function sessionFromGuideSearch(search: string | null, day: string) {
  const prefix = `${day}:`;
  return search?.startsWith(prefix) ? search.slice(prefix.length) : null;
}

export function guideNavigation(
  search: Record<string, unknown>,
  workout: string | null,
) {
  return {
    search: { ...search, workout: workout ?? undefined },
    replace: workout === null || "workout" in search,
    resetScroll: false,
  };
}
