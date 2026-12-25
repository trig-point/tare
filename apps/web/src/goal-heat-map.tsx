import { useQuery } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, Minus } from "lucide-react";
import { type KeyboardEvent, useEffect, useState } from "react";
import {
  dayName,
  type GoalDay,
  goalShade,
  goalsQuery,
  stepDay,
} from "./goals-api.ts";
import { Button, cn } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";

const shades = [
  "var(--color-bg-sunk)",
  ...[30, 55, 78, 100].map(
    (percent) =>
      `color-mix(in srgb, var(--color-ok) ${percent}%, var(--color-bg-sunk))`,
  ),
];
const card = "mt-3 rounded-(--radius) border border-border bg-surface p-4";

/** One square per day for about six months, greener for each goal met. */
export function GoalHeatMap({
  person,
  today,
  online,
}: {
  person: number;
  today: string;
  online: boolean;
}) {
  const goals = useQuery({ ...goalsQuery(person, today), enabled: online });
  const [chosen, setChosen] = useState<string>();
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const days = goals.data;
  const found = days?.findIndex((day) => day.day === chosen) ?? -1;
  const shownIndex = found === -1 ? (days?.length ?? 0) - 1 : found;
  const shown = days?.[shownIndex];
  const shownDay = shown?.day;
  useEffect(() => {
    // Runs for each new scroller element and each new chosen day, not on a refetch, so a refresh keeps the position.
    if (scroller && shownDay) reveal(scroller);
  }, [scroller, shownDay]);
  const alert = goals.isError && (
    <p role="alert" className="mt-3">
      Couldn’t load goals
    </p>
  );
  if (!days)
    return (
      alert ||
      (online ? (
        <section aria-label="Daily goals" aria-busy="true" className={card}>
          <div className="h-[124px] motion-safe:animate-pulse rounded-(--radius) bg-bg-sunk" />
          <div className="mt-3 h-14" />
        </section>
      ) : null)
    );
  const choose = (next: number) => {
    const day = days[next];
    if (day) setChosen(day.day);
  };
  const move = (event: KeyboardEvent<HTMLButtonElement>, from: number) => {
    const next = stepDay(event.key, from, days.length);
    if (next === undefined) return;
    event.preventDefault();
    choose(next);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>("button")
      [next]?.focus();
  };
  return (
    <section aria-label="Daily goals" className={card}>
      <div ref={setScroller} className="overflow-x-auto p-1.5">
        <div className="grid w-max grid-flow-col grid-rows-7 gap-[3px]">
          {days.map((day, dayIndex) => (
            <GoalSquare
              key={day.day}
              day={day}
              chosen={dayIndex === shownIndex}
              choose={() => choose(dayIndex)}
              move={(event) => move(event, dayIndex)}
            />
          ))}
        </div>
      </div>
      {shown && (
        <GoalList
          day={shown}
          previous={shownIndex > 0 ? () => choose(shownIndex - 1) : undefined}
          next={
            shownIndex < days.length - 1
              ? () => choose(shownIndex + 1)
              : undefined
          }
        />
      )}
      {alert}
    </section>
  );
}

/** Scrolls the chosen square into the scroller's view without moving focus or the page. */
function reveal(scroller: HTMLDivElement) {
  const square = scroller.querySelector('[aria-pressed="true"]');
  if (!square) return;
  const view = scroller.getBoundingClientRect();
  const box = square.getBoundingClientRect();
  const margin = 8;
  if (box.left < view.left + margin)
    scroller.scrollLeft += box.left - view.left - margin;
  else if (box.right > view.right - margin)
    scroller.scrollLeft += box.right - view.right + margin;
}

function GoalSquare({
  day,
  chosen,
  choose,
  move,
}: {
  day: GoalDay;
  chosen: boolean;
  choose: () => void;
  move: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { met, applied, level, complete } = goalShade(day);
  // Squares stay small so months fit; Previous day and Next day are the touch-sized controls.
  return (
    <button
      type="button"
      data-slot="goal-day"
      data-touch-exempt=""
      tabIndex={chosen ? 0 : -1}
      aria-label={`${dayName(day.day)}: ${applied ? `${met} of ${applied} goals met` : "Holiday"}`}
      aria-pressed={chosen}
      className={cn(
        "grid size-3.5 place-items-center rounded-[2px] p-0 ring-1 ring-border ring-inset focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent",
        chosen && "outline-2 outline-offset-1 outline-ink",
      )}
      style={{ background: shades[level] }}
      onClick={choose}
      onKeyDown={move}
    >
      {complete && (
        <span
          data-complete=""
          className="size-1 rounded-full bg-surface"
          aria-hidden="true"
        />
      )}
    </button>
  );
}

function GoalList({
  day,
  previous,
  next,
}: {
  day: GoalDay;
  previous: (() => void) | undefined;
  next: (() => void) | undefined;
}) {
  const { met, applied } = goalShade(day);
  return (
    <div className="mt-3">
      <div className="flex items-center gap-1">
        <p
          aria-live="polite"
          aria-atomic="true"
          className="m-0 grow text-step--1 text-ink-2"
        >
          {/* Only a holiday has no goals: every other day has water. */}
          {dayName(day.day)} ·{" "}
          {applied ? `${met} of ${applied} met` : "Holiday"}
        </p>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Previous day"
          className={press}
          disabled={!previous}
          onClick={previous}
        >
          <ChevronLeft />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Next day"
          className={press}
          disabled={!next}
          onClick={next}
        >
          <ChevronRight />
        </Button>
      </div>
      <ul className="m-0 mt-1 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
        {day.goals.map((goal) => (
          <li
            key={`${goal.goal}-${goal.label}`}
            className={cn(
              "flex min-w-0 items-center gap-1 [overflow-wrap:anywhere]",
              goal.met ? "text-ink" : "text-ink-2",
            )}
          >
            {goal.met ? (
              <Check aria-hidden="true" className="size-4 shrink-0 text-ok" />
            ) : (
              <Minus aria-hidden="true" className="size-4 shrink-0" />
            )}
            <span className="sr-only">{goal.met ? "Met" : "Not met"}</span>
            <span className="min-w-0">{goal.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
