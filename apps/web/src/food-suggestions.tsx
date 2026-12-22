import { useMutation } from "@tanstack/react-query";
import type { Session } from "./api.ts";
import { enqueueFood } from "./food-api.ts";
import type { OutboxReplay } from "./outbox-replay.ts";
import type { QueueEntry } from "./outbox-store.ts";
import { Button } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";
import { displayNumber, type TodayData } from "./today-api.ts";

type Suggestion = TodayData["food_suggestions"][number];

/** Saved foods the engine suggests the day after a dose. */
export function FoodSuggestions({
  suggestions,
  ...rest
}: {
  suggestions: Suggestion[];
  person: Session["user"];
  replay: OutboxReplay;
  pending: QueueEntry[];
}) {
  return suggestions.map((food) => (
    <SuggestionRow key={food.food_id} food={food} {...rest} />
  ));
}

function SuggestionRow({
  food,
  person,
  replay,
  pending,
}: {
  food: Suggestion;
  person: Session["user"];
  replay: OutboxReplay;
  pending: QueueEntry[];
}) {
  const log = useMutation({
    networkMode: "always",
    mutationFn: () =>
      enqueueFood(
        replay,
        person,
        {
          reference: { kind: "food", id: food.food_id },
          name: food.name,
          brand: null,
          serving: null,
          kcal: food.kcal,
          protein_g: food.protein_g,
        },
        "1",
      ),
  });
  // Stays hidden between the outbox send and the next Today read, so one tap logs once.
  const queued = pending.some((entry) => entry.body.food_id === food.food_id);
  if (queued || log.isSuccess) return null;
  return (
    <section
      aria-label="Low-appetite day"
      className="mt-3 flex flex-wrap items-center gap-3 rounded-(--radius) border border-border bg-surface p-4"
    >
      <div className="min-w-0 grow">
        <p className="m-0 font-semibold">Low-appetite day</p>
        <p className="numeric m-0 text-step--1 text-ink-2">
          {food.protein_g === null
            ? "Protein unknown"
            : `${displayNumber(food.protein_g)} g protein`}
          {" · "}
          {food.kcal === null
            ? "Calories unknown"
            : `${displayNumber(food.kcal)} kcal`}
        </p>
        {log.isError && <p role="alert">Not saved</p>}
      </div>
      <Button
        className={`max-w-full whitespace-normal [overflow-wrap:anywhere] ${press}`}
        disabled={log.isPending}
        onClick={() => log.mutate()}
      >
        Log {food.name}
      </Button>
    </section>
  );
}
