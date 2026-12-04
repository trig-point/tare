import { useQuery } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, Minus } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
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
  const scroller = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);
  const days = goals.data;
  useEffect(() => {
    // Opens on the latest weeks once; a refresh keeps the viewed position.
    if (!days || !scroller.current || scrolled.current) return;
    scrolled.current = true;
    scroller.current.scrollLeft = scroller.current.scrollWidth;
  }, [days]);
  if (goals.isError)
    return (
      <p role="alert" className="mt-3">
        Couldn’t load goals
      </p>
    );
  if (!days)
    return online ? (
      <section aria-label="Daily goals" aria-busy="true" className={card}>
        <div className="h-[124px] animate-pulse rounded-(--radius) bg-bg-sunk" />
        <div className="mt-3 h-14" />
      </section>
    ) : null;
  const found = days.findIndex((day) => day.day === chosen);
  const shownIndex = found === -1 ? days.length - 1 : found;
  const shown = days[shownIndex];
  const choose = (next: number) => {
    const day = days[next];
    if (day) setChosen(day.day);
  };
  const move = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = stepDay(event.key, shownIndex, days.length);
    if (next === undefined) return;
    event.preventDefault();
    choose(next);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>("button")
      [next]?.focus();
  };
  return (
    <section aria-label="Daily goals" className={card}>
      <div ref={scroller} className="overflow-x-auto p-1">
        <div className="grid w-max grid-flow-col grid-rows-7 gap-[3px]">
          {days.map((day, dayIndex) => (
            <GoalSquare
              key={day.day}
              day={day}
              chosen={dayIndex === shownIndex}
              choose={() => choose(dayIndex)}
              move={move}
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
    </section>
  );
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
      aria-label={`${dayName(day.day)}: ${met} of ${applied} goals met`}
      aria-pressed={chosen}
      className={cn(
        "grid size-3.5 place-items-center rounded-[2px] p-0 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent",
        chosen && "outline-2 outline-offset-1 outline-ink",
      )}
      style={{ background: shades[level] }}
      onClick={choose}
      onMouseEnter={choose}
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
        <p className="m-0 grow text-step--1 text-ink-2">
          {dayName(day.day)} · {met} of {applied} met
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
              goal.met ? "text-ink" : "text-ink-3",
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
