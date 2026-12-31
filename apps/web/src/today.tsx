import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { ChevronRight, X } from "lucide-react";
import { Tabs } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import type { Session } from "./api.ts";
import { type BodyUnits, formatBodyWeight, weightUnit } from "./body-units.ts";
import { pendingCardFoods, todayWithCardConfirms } from "./card-confirm.ts";
import { refreshDays } from "./days-api.ts";
import { DueDoses } from "./due-doses.tsx";
import { FoodSuggestions } from "./food-suggestions.tsx";
import { GoalHeatMap } from "./goal-heat-map.tsx";
import { BodyCard } from "./health.tsx";
import { HolidayAction } from "./holiday.tsx";
import type { OutboxReplay } from "./outbox-replay.ts";
import type { QueueEntry } from "./outbox-store.ts";
import { TargetCard } from "./profile.tsx";
import { questionsKey, readQuestions } from "./questions-api.ts";
import { Button, cn, TabsList, TabsTrigger } from "./shared/ui/index.ts";
import { DaySignOff } from "./sign-off.tsx";
import { Disclosure, press, Slots } from "./slots.tsx";
import {
  dismissTargetNotice,
  displayNumber,
  kcalRangeText,
  nutrientLabels,
  nutrients,
  refreshToday,
  settledSince,
  type TodayData,
  todayQuery,
  totalText,
} from "./today-api.ts";
import { IntakeEntry, row, WeightEntry } from "./today-log-rows.tsx";
import { RoutedWorkoutGuideEntry } from "./workout-guide-screen.tsx";

export function Today({
  person,
  records,
  online,
  units = "metric",
  replay,
}: {
  replay: OutboxReplay;
  person: Session["user"];
  records: QueueEntry[];
  online: boolean;
  units?: BodyUnits;
}) {
  const hasWorkout = useRouterState({
    select: ({ location }) => "workout" in location.search,
  });
  const [view, setView] = useState(hasWorkout ? "body" : "food");
  const client = useQueryClient();
  const today = useQuery({ ...todayQuery(person.id), enabled: online });
  const questions = useQuery({
    queryKey: questionsKey(person.id),
    queryFn: ({ signal }) => readQuestions(signal),
    enabled: online,
  });
  const saved = new Set(
    [...(today.data?.entries ?? []), ...(today.data?.weights ?? [])].map(
      (entry) => entry.client_id,
    ),
  );
  const pending = records.filter(
    (entry) =>
      entry.kind !== "card_confirm" &&
      entry.state === "pending" &&
      !saved.has(entry.client_id),
  );
  const displayToday =
    today.data && todayWithCardConfirms(today.data, records, person.id);
  const pendingFoods = pendingCardFoods(today.data, records, person.id);
  const open = questions.data?.length ?? 0;
  const status = today.isError ? (
    <p role="alert">Couldn’t load today</p>
  ) : (
    !today.data &&
    !online && <p className="m-0 text-ink-2">Today unavailable offline</p>
  );
  return (
    <section aria-label="Today" className="today-screen pt-2 pb-6">
      <div className="page-head items-start">
        <div>
          <h1 className="mb-1">Today</h1>
          <p className="m-0 min-h-[1.45em] text-ink-2">
            {today.data && dayLabel(today.data.day)}
          </p>
        </div>
        {open > 0 && (
          <Link
            to="/questions"
            className={cn(
              "mt-4 inline-flex min-h-11 items-center gap-1 font-medium text-accent no-underline",
              press,
            )}
          >
            {open} {open === 1 ? "question" : "questions"}
            <ChevronRight aria-hidden="true" className="size-4" />
          </Link>
        )}
      </div>
      <DueDoses
        person={person.id}
        online={online}
        timezone={today.data?.timezone}
      />
      {today.data && (
        <FoodSuggestions
          suggestions={today.data.food_suggestions}
          person={person}
          replay={replay}
          records={records}
        />
      )}
      {today.data && (
        <GoalHeatMap
          person={person.id}
          today={today.data.day}
          online={online}
        />
      )}
      {/* The bare Radix root and panels carry no data-slot, so Body keeps its base styles. */}
      <Tabs.Root
        value={hasWorkout ? "body" : view}
        onValueChange={setView}
        className="group/tabs mt-3 flex flex-col gap-5"
      >
        <TabsList
          variant="line"
          aria-label="Today view"
          className="w-full border-b border-border p-0 group-data-[orientation=horizontal]/tabs:h-11 md:w-88"
        >
          <TabsTrigger value="food" className={tab}>
            Food
          </TabsTrigger>
          <TabsTrigger value="body" className={tab}>
            Body
          </TabsTrigger>
        </TabsList>
        <Tabs.Content value="food" forceMount className={enter}>
          {status}
          <div className="grid gap-5 md:grid-cols-2 md:grid-rows-[auto_auto_auto_1fr] md:gap-x-8">
            {(today.data || (online && !today.isError)) && (
              <div className="order-1 md:col-start-1">
                <Remaining today={displayToday} />
                {displayToday?.kcal_range && (
                  <p className="m-0 mt-2 text-step--1 text-ink-2">
                    <span className="numeric">
                      {kcalRangeText(
                        displayToday.kcal_range.low,
                        displayToday.kcal_range.high,
                      )}
                    </span>{" "}
                    eaten
                  </p>
                )}
                <RoughDay kcal={today.data?.rough_day_kcal} />
              </div>
            )}
            <Slots person={person.id} online={online} />
            {today.data?.target_notice && (
              <div className="order-3 md:col-start-1">
                <TargetNotice
                  notice={today.data.target_notice}
                  online={online}
                  refresh={() => refreshToday(client, person.id)}
                />
              </div>
            )}
            {today.data && (
              <div className="order-5 md:col-start-1">
                <Disclosure summary="All nutrients">
                  <dl className="m-0 [&_dd]:numeric">
                    {nutrients.map((key) => (
                      <div key={key}>
                        <dt>{nutrientLabels[key]}</dt>
                        <dd>
                          {totalText((displayToday ?? today.data).totals[key])}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </Disclosure>
                <Disclosure summary="How your target is set">
                  <div className="[&_p]:my-2 [&_section]:p-0">
                    <TargetCard today={displayToday ?? today.data} />
                  </div>
                </Disclosure>
              </div>
            )}
            <div className="order-6 md:col-start-1">
              <FoodLog
                person={person.id}
                today={today.data}
                pending={pending}
                pendingFoods={pendingFoods}
                online={online}
                units={units}
              />
            </div>
          </div>
        </Tabs.Content>
        <Tabs.Content value="body" forceMount className={enter}>
          {status}
          <RoutedWorkoutGuideEntry
            key={person.id}
            person={person.id}
            day={today.data?.day}
            units={units}
            online={online}
            refresh={() => refreshToday(client, person.id)}
          />
          {today.data && (
            <BodyCard
              person={person.id}
              day={today.data.day}
              timezone={today.data.timezone}
              online={online}
            />
          )}
        </Tabs.Content>
      </Tabs.Root>
    </section>
  );
}

// Both panels stay mounted so Body's queries load with Today and Food keeps an open edit form.
const enter =
  "data-[state=active]:animate-[screen-enter_var(--motion-tab)_var(--motion-ease-enter)] data-[state=inactive]:hidden";
const tab =
  "h-full duration-(--motion-tab) ease-move after:duration-(--motion-tab) group-data-[orientation=horizontal]/tabs:after:bottom-[-1px]";

function dayLabel(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString([], {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

function RoughDay({ kcal }: { kcal: number | null | undefined }) {
  const rounded = Math.round(kcal ?? 0);
  if (rounded === 0) return null;
  return (
    <p className="m-0 mt-2 text-step--1 text-ink-2">
      Could shift your average by{" "}
      <span className="numeric">{displayNumber(rounded)}</span> kcal
    </p>
  );
}

/** Calories and protein left, or a placeholder of the same size while Today loads. */
function Remaining({ today }: { today: TodayData | undefined }) {
  const metrics = [
    ["Calories left", "kcal", "", " kcal"],
    ["Protein left", "protein_g", " g", " g"],
  ] as const;
  return (
    <div
      aria-busy={!today}
      className="grid grid-cols-2 rounded-(--radius) border border-border bg-surface"
    >
      {metrics.map(([label, key, suffix, unit]) => {
        const left = today?.remaining[key] ?? null;
        const total = today?.totals[key];
        const target = today?.target.status === "ready" && today.target[key];
        return (
          <div
            key={key}
            className="min-w-0 p-4 [&+&]:border-l [&+&]:border-border"
          >
            <p className="m-0 text-ink-2">{label}</p>
            {!today ? (
              <div className="mt-1 mb-1 h-10 w-24 animate-pulse rounded-(--radius) bg-bg-sunk" />
            ) : (
              <p
                className={cn(
                  "numeric m-0 mt-1 leading-tight [overflow-wrap:anywhere]",
                  left === null ? "text-[26px]" : "text-[32px]",
                  left !== null && left < 0 && "text-caution",
                )}
              >
                {left === null
                  ? "Unknown"
                  : `${displayNumber(Math.abs(left))}${suffix}${left < 0 ? " over" : ""}`}
              </p>
            )}
            <p className="m-0 mt-2 min-h-[1.45em] text-step--1 text-ink-2">
              {total &&
                (total.complete && total.total !== null ? (
                  <>
                    <span className="numeric">
                      {displayNumber(total.total)}
                      {suffix}
                    </span>{" "}
                    eaten
                  </>
                ) : (
                  <>
                    <span className="numeric">
                      {displayNumber(total.known_subtotal)}
                      {suffix}
                    </span>{" "}
                    + incomplete eaten
                  </>
                ))}
            </p>
            <p className="m-0 min-h-[1.45em] text-step--1 text-ink-2">
              {today &&
                (target === false ? (
                  "No target yet"
                ) : (
                  <>
                    <span className="numeric text-ink">
                      {displayNumber(target)}
                    </span>
                    {unit} target
                  </>
                ))}
            </p>
          </div>
        );
      })}
    </div>
  );
}

function FoodLog({
  person,
  today,
  pending,
  pendingFoods,
  online,
  units,
}: {
  person: number;
  today: TodayData | undefined;
  pending: QueueEntry[];
  pendingFoods: ReturnType<typeof pendingCardFoods>;
  online: boolean;
  units: BodyUnits;
}) {
  const client = useQueryClient();
  return (
    <section aria-label="Food log" className="p-0">
      <h2 className="mt-2 mb-1">Food log</h2>
      <ul className={list} aria-label="Pending entries">
        {pendingFoods.map((food) => (
          <li key={food.id} className={row}>
            <strong>{food.name}</strong>
            <span className="col-span-2 justify-self-end rounded-(--radius) bg-bg-sunk px-2 py-0.5 text-step--1 text-ink-2">
              Pending
            </span>
          </li>
        ))}
        {pending.map((entry) => (
          <li key={entry.client_id} className={row}>
            <strong>
              {entry.kind === "weight"
                ? `${formatBodyWeight(Number(entry.body.weight_kg), units)} ${weightUnit(units)}`
                : String(entry.body.name ?? "Food")}
            </strong>
            <span className="col-span-2 justify-self-end rounded-(--radius) bg-bg-sunk px-2 py-0.5 text-step--1 text-ink-2">
              Pending
            </span>
          </li>
        ))}
      </ul>
      {today && (
        <>
          <ul className={list}>
            {today.entries.map((entry) => (
              <IntakeEntry
                key={entry.id}
                entry={entry}
                timezone={today.timezone}
                online={online}
                refresh={async () => {
                  await Promise.all([
                    refreshToday(client, person),
                    refreshDays(client, person),
                  ]);
                }}
              />
            ))}
          </ul>
          {today.entries.length === 0 && pendingFoods.length === 0 && (
            <p className="my-3 text-ink-2">No food entries</p>
          )}
          {today.weights.length > 0 && (
            <ul className={list} aria-label="Weights">
              {today.weights.map((entry) => (
                <WeightEntry
                  key={entry.id}
                  units={units}
                  entry={entry}
                  timezone={today.timezone}
                  online={online}
                  refresh={() => refreshToday(client, person)}
                />
              ))}
            </ul>
          )}
          <HolidayAction
            key={today.day}
            day={today.day}
            holiday={today.holiday}
            online={online}
            refresh={async () => {
              await Promise.all([
                refreshToday(client, person),
                refreshDays(client, person),
              ]);
            }}
          />
          <div className="[&_section]:pt-4 [&_section]:pb-0">
            <DaySignOff
              person={person}
              today={today.day}
              timezone={today.timezone}
              online={online}
            />
          </div>
        </>
      )}
    </section>
  );
}

const list = "m-0 list-none p-0";

/** Refreshes Today and the day history when queued entries settle, on every tab. */
export function useSettledRefresh(
  person: number,
  replay: OutboxReplay,
  records: QueueEntry[],
) {
  const client = useQueryClient();
  const currentRecords = useRef(records);
  currentRecords.current = records;
  useEffect(() => {
    let previousPending = new Set(
      currentRecords.current
        .filter(
          (entry) => entry.person_id === person && entry.state === "pending",
        )
        .map((entry) => entry.client_id),
    );
    const unsubscribe = replay.subscribe((snapshot) => {
      const changes = settledSince(previousPending, snapshot, person);
      previousPending = changes.pending;
      if (changes.settled)
        void Promise.all([
          refreshToday(client, person),
          refreshDays(client, person),
        ]);
    });
    return () => {
      unsubscribe();
    };
  }, [client, replay, person]);
}

function TargetNotice({
  notice,
  online,
  refresh,
}: {
  notice: NonNullable<TodayData["target_notice"]>;
  online: boolean;
  refresh: () => Promise<void>;
}) {
  const dismiss = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!online || !navigator.onLine) throw new Error("Offline");
      await dismissTargetNotice(notice.id);
    },
    onSuccess: refresh,
  });
  return (
    <section
      aria-label="Target changed"
      className="flex items-start gap-3 rounded-(--radius) bg-bg-sunk py-3 pr-2 pl-4"
    >
      <div className="grow">
        <p className="m-0 font-semibold">Target changed</p>
        <p className="m-0 mt-1 text-step--1 text-ink-2">
          {(
            [
              [notice.old_kcal, notice.new_kcal, "kcal"],
              [notice.old_protein_g, notice.new_protein_g, "g protein"],
            ] as const
          )
            .filter(([before, after]) => before !== after)
            .map(([before, after, unit]) => (
              <span key={unit} className="mr-3 inline-block">
                <span className="numeric">
                  {displayNumber(before)} → {displayNumber(after)}
                </span>{" "}
                {unit}
              </span>
            ))}
        </p>
        {dismiss.isError && <p role="alert">Couldn’t dismiss</p>}
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Dismiss"
        className={press}
        disabled={!online || dismiss.isPending}
        onClick={() => dismiss.mutate()}
      >
        <X />
      </Button>
    </section>
  );
}
