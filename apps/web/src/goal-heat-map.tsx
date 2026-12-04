import { useQuery } from "@tanstack/react-query";
import { Check, Minus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type GoalDay, goalShade, goalsQuery } from "./goals-api.ts";
import { cn } from "./shared/ui/index.ts";

const shades = [
  "var(--color-bg-sunk)",
  ...[30, 55, 78, 100].map(
    (percent) =>
      `color-mix(in srgb, var(--color-ok) ${percent}%, var(--color-bg-sunk))`,
  ),
];

function dayName(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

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
  const days = goals.data;
  useEffect(() => {
    // Opens on the latest weeks when the grid is wider than the screen.
    if (days && scroller.current)
      scroller.current.scrollLeft = scroller.current.scrollWidth;
  }, [days]);
  if (goals.isError)
    return (
      <p role="alert" className="mt-3">
        Couldn’t load goals
      </p>
    );
  if (!days) return null;
  const shown = days.find((day) => day.day === chosen) ?? days.at(-1);
  return (
    <section
      aria-label="Daily goals"
      className="mt-3 rounded-(--radius) border border-border bg-surface p-4"
    >
      <div ref={scroller} className="overflow-x-auto p-1">
        <div className="grid w-max grid-flow-col grid-rows-7 gap-[3px]">
          {days.map((day) => (
            <GoalSquare
              key={day.day}
              day={day}
              chosen={day.day === shown?.day}
              choose={() => setChosen(day.day)}
            />
          ))}
        </div>
      </div>
      {shown && <GoalList day={shown} />}
    </section>
  );
}

function GoalSquare({
  day,
  chosen,
  choose,
}: {
  day: GoalDay;
  chosen: boolean;
  choose: () => void;
}) {
  const { met, applied, level, complete } = goalShade(day);
  // Squares stay small so months fit; the list below names the chosen day's goals.
  return (
    <button
      type="button"
      data-slot="goal-day"
      data-touch-exempt=""
      aria-label={`${dayName(day.day)}: ${met} of ${applied} goals met`}
      aria-pressed={chosen}
      className={cn(
        "grid size-3.5 place-items-center rounded-[2px] p-0",
        chosen && "outline-2 outline-offset-1 outline-ink",
      )}
      style={{ background: shades[level] }}
      onClick={choose}
      onFocus={choose}
      onMouseEnter={choose}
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

function GoalList({ day }: { day: GoalDay }) {
  const { met, applied } = goalShade(day);
  return (
    <div className="mt-3">
      <p className="m-0 text-step--1 text-ink-2">
        {dayName(day.day)} · {met} of {applied} met
      </p>
      <ul className="m-0 mt-1 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
        {day.goals.map((goal) => (
          <li
            key={`${goal.goal}-${goal.label}`}
            className={cn(
              "flex items-center gap-1",
              goal.met ? "text-ink" : "text-ink-3",
            )}
          >
            {goal.met ? (
              <Check aria-label="Met" className="size-4 text-ok" />
            ) : (
              <Minus aria-label="Not met" className="size-4" />
            )}
            {goal.label}
          </li>
        ))}
      </ul>
    </div>
  );
}
