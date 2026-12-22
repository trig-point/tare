import type { Database } from "better-sqlite3";
import { z } from "zod";
import { shiftDay } from "../logging/day.ts";
import { listDoses } from "../queries/medications/list-doses.ts";
import { listNextDayFoods } from "../queries/medications/list-next-day-foods.ts";
import { selectSuggestableFood } from "../queries/medications/select-suggestable-food.ts";
import { selectIntakeByClient } from "../queries/select-intake-by-client.ts";
import { type DosePerson, tareDay } from "./store.ts";

export const foodSuggestionSchema = z.strictObject({
  food_id: z.number(),
  source_food_id: z.number().nullable(),
  client_id: z.string(),
  name: z.string(),
  kcal: z.number().nullable(),
  protein_g: z.number().nullable(),
});

export const isSuggestable = (
  database: Database,
  user_id: number,
  id: number,
) => Boolean(selectSuggestableFood(database, { user_id, id }));

// One key per food and day, so repeat taps and replays make one entry.
export const suggestedFoodKey = (day: string, food_id: number) =>
  `suggested-food:${day}:${food_id}`;

/** Foods to suggest on `day`: named by a medication taken the day before, not yet eaten. */
export function readFoodSuggestions(
  database: Database,
  person: DosePerson,
  day: string,
  eaten: { food_id: number | null; source_food_id: number | null }[],
) {
  const yesterday = shiftDay(day, -1);
  const suggestions = new Map<number, z.infer<typeof foodSuggestionSchema>>();
  for (const {
    medication_id,
    food_id,
    source_food_id,
    ...food
  } of listNextDayFoods(database, { user_id: person.id })) {
    // An entry names its food by either column, as usual foods and Today read it.
    const logged = eaten.some(
      (entry) =>
        entry.food_id === food_id ||
        (source_food_id !== null && entry.source_food_id === source_food_id),
    );
    const client_id = suggestedFoodKey(day, food_id);
    // A moved entry still owns the key, so a tap would add nothing.
    if (
      logged ||
      selectIntakeByClient(database, { user_id: person.id, client_id })
    )
      continue;
    const taken = listDoses(database, { medication_id }).some(
      (dose) =>
        dose.status === "taken" &&
        dose.taken_at !== null &&
        tareDay(dose.taken_at, person) === yesterday,
    );
    if (taken)
      suggestions.set(food_id, {
        food_id,
        source_food_id,
        client_id,
        ...food,
      });
  }
  return [...suggestions.values()];
}
