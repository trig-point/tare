import {
  type QueryClient,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import type { Session } from "./api.ts";
import { enqueueFood } from "./food-api.ts";
import type { OutboxReplay } from "./outbox-replay.ts";
import type { QueueEntry } from "./outbox-store.ts";
import { Button } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";
import {
  displayNumber,
  refreshToday,
  type TodayData,
  todayKey,
} from "./today-api.ts";

type Suggestion = TodayData["food_suggestions"][number];

/** Saved foods the engine suggests the day after a dose. */
export function FoodSuggestions({
  suggestions,
  ...rest
}: {
  suggestions: Suggestion[];
  day: string;
  person: Session["user"];
  replay: OutboxReplay;
  pending: QueueEntry[];
}) {
  return suggestions.map((food) => (
    <SuggestionRow key={food.food_id} food={food} {...rest} />
  ));
}

/** Resolves once the queued entry is sent; throws if the server rejects it. */
function sent(replay: OutboxReplay, person: number, clientId: string) {
  return new Promise<void>((resolve, reject) => {
    const unsubscribe = replay.subscribe((snapshot) => {
      if (
        snapshot.type !== "ready" ||
        snapshot.session.session?.user.id !== person
      )
        return;
      const entry = snapshot.records.find(
        (record) => record.client_id === clientId,
      );
      if (entry?.state === "pending") return;
      unsubscribe();
      if (entry) reject(new Error("Rejected"));
      else resolve();
    });
  });
}

/** One tap's log, pending until sent. Its key ties it to the day and outlives the row. */
export function suggestionLog(
  client: QueryClient,
  replay: OutboxReplay,
  person: Session["user"],
  day: string,
  food: Suggestion,
) {
  return {
    mutationKey: ["food-suggestion", person.id, day, food.food_id],
    networkMode: "always" as const,
    mutationFn: async () => {
      const { client_id } = await enqueueFood(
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
      );
      await sent(replay, person.id, client_id);
      // Only a read started after the send may bring the suggestion back.
      const queryKey = todayKey(person.id);
      await client.cancelQueries({ queryKey });
      client.setQueryData<TodayData>(queryKey, (today) =>
        today?.day === day
          ? {
              ...today,
              food_suggestions: today.food_suggestions.filter(
                (other) => other.food_id !== food.food_id,
              ),
            }
          : today,
      );
      void refreshToday(client, person.id);
    },
  };
}

function SuggestionRow({
  food,
  day,
  person,
  replay,
  pending,
}: {
  food: Suggestion;
  day: string;
  person: Session["user"];
  replay: OutboxReplay;
  pending: QueueEntry[];
}) {
  const options = suggestionLog(useQueryClient(), replay, person, day, food);
  const log = useMutation(options);
  const latest = useMutationState({
    filters: { mutationKey: options.mutationKey },
    select: (mutation) => mutation.state.status,
  }).at(-1);
  // The queued record still hides the row after a reload drops the mutation.
  const queued = pending.some((entry) => entry.body.food_id === food.food_id);
  if (queued || latest === "pending") return null;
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
        {latest === "error" && <p role="alert">Not saved</p>}
      </div>
      <Button
        className={`max-w-full whitespace-normal [overflow-wrap:anywhere] ${press}`}
        onClick={() => log.mutate()}
      >
        Log {food.name}
      </Button>
    </section>
  );
}
