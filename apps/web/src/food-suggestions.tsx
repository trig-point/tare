import {
  hashKey,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { Session } from "./api.ts";
import { enqueueFood } from "./food-api.ts";
import type { OutboxReplay } from "./outbox-replay.ts";
import type { QueueEntry } from "./outbox-store.ts";
import { Button } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";
import { displayNumber, type TodayData, todayKey } from "./today-api.ts";

type Suggestion = TodayData["food_suggestions"][number];

/** Saved foods the engine suggests the day after a dose. */
export function FoodSuggestions({
  suggestions,
  ...rest
}: {
  suggestions: Suggestion[];
  person: Session["user"];
  replay: OutboxReplay;
  records: QueueEntry[];
}) {
  return suggestions.map((food) => (
    <SuggestionRow key={food.client_id} food={food} {...rest} />
  ));
}

/** Whether the queue lets the row show, and whether its last tap was refused. */
function suggestionRow(food: Suggestion, records: QueueEntry[]) {
  const intakes = records.filter((entry) => entry.kind === "intake");
  const hidden = intakes.some(
    (entry) =>
      entry.state === "pending" &&
      (entry.client_id === food.client_id ||
        entry.body.food_id === food.food_id ||
        (food.source_food_id !== null &&
          entry.body.source_food_id === food.source_food_id)),
  );
  const refused = intakes.some(
    (entry) =>
      entry.state === "rejected" &&
      entry.client_id === food.client_id &&
      entry.error_code !== "already_saved",
  );
  return { hidden, refused };
}

/** Calls `done` when a read of `queryKey` that starts from now on succeeds. */
function afterNewRead(
  client: QueryClient,
  queryKey: readonly unknown[],
  done: () => void,
) {
  const hash = hashKey(queryKey);
  let started = false;
  const stop = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.query.queryHash !== hash) return;
    if (event.action.type === "fetch") started = true;
    else if (started && event.action.type === "success") {
      stop();
      done();
    }
  });
  void client.invalidateQueries({ queryKey, exact: true });
  return stop;
}

/** Calls `end` once a queued tap is refused, or is sent and Today is read again. */
export function watchTap(
  client: QueryClient,
  replay: OutboxReplay,
  person: number,
  key: string,
  end: () => void,
) {
  let stopRead = () => {};
  const stopQueue = replay.subscribe((snapshot) => {
    if (
      snapshot.type !== "ready" ||
      snapshot.session.session?.user.id !== person
    )
      return;
    const entry = snapshot.records.find((record) => record.client_id === key);
    if (entry?.state === "pending") return;
    stopQueue();
    if (entry) end();
    // An earlier read may predate the entry and still suggest the food.
    else stopRead = afterNewRead(client, todayKey(person), end);
  });
  return () => {
    stopQueue();
    stopRead();
  };
}

function SuggestionRow({
  food,
  person,
  replay,
  records,
}: {
  food: Suggestion;
  person: Session["user"];
  replay: OutboxReplay;
  records: QueueEntry[];
}) {
  const client = useQueryClient();
  const [tap, setTap] = useState<"idle" | "saving" | "queued" | "failed">(
    "idle",
  );
  useEffect(() => {
    if (tap !== "queued") return;
    return watchTap(client, replay, person.id, food.client_id, () =>
      setTap("idle"),
    );
  }, [tap, client, replay, person.id, food.client_id]);
  const { hidden, refused } = suggestionRow(food, records);
  if (hidden || tap === "saving" || tap === "queued") return null;
  const log = async () => {
    setTap("saving");
    try {
      await enqueueFood(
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
        undefined,
        food.client_id,
      );
      setTap("queued");
    } catch {
      setTap("failed");
    }
  };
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
        {(refused || tap === "failed") && <p role="alert">Not saved</p>}
      </div>
      <Button
        className={`max-w-full whitespace-normal [overflow-wrap:anywhere] ${press}`}
        onClick={() => void log()}
      >
        Log {food.name}
      </Button>
    </section>
  );
}
