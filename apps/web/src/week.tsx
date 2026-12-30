import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { z } from "zod";
import { DayDelivery } from "./day-delivery.tsx";
import { payersQuery } from "./day-delivery-api.ts";
import { dayName } from "./goals-api.ts";
import { Prep } from "./prep.tsx";
import { prepActions, prepFailureText } from "./prep-api.ts";
import { formatPrice } from "./restaurant-browse.ts";
import { accountKey, readAccount } from "./settings-api.ts";
import { Button, cn } from "./shared/ui/index.ts";
import { Badge, itemName } from "./slots.tsx";
import { displayNumber } from "./today-api.ts";
import {
  groupFoodPurchases,
  type OpenWeekView,
  type OrderIntent,
  openWeeksQuery,
  weekViewQuery,
} from "./week-api.ts";

const search = z.object({ start: z.iso.date().optional().catch(undefined) });
const reasonText: Record<string, string> = {
  protein_short: "Protein is short",
  kcal_over: "Calories are over",
  unknown_nutrition: "Some nutrition is unknown",
  empty_slot: "A slot is empty",
  lunch_order_missing: "No lunch order",
  order_too_early: "Order too early",
};
const statusText = {
  pass: "Pass",
  fail: "Fail",
  free: "Free day",
  not_judged: "Not checked",
};
const budgetText: Record<string, string> = {
  groceries: "Groceries",
  lunch: "Lunch",
  toss_up: "Toss-up",
};
const approvalText = {
  draft: "Draft",
  submitted: "Waiting for your approval",
  approved: "Approved",
  changes_requested: "Changes requested",
};
const words = (value: string) =>
  `${value.charAt(0).toUpperCase()}${value.slice(1).replaceAll("_", " ")}`;

export function Week({ person, online }: { person: number; online: boolean }) {
  const { start } = search.parse(
    useRouterState({ select: (state) => state.location.search }),
  );
  const view = useQuery({ ...weekViewQuery(person, start), enabled: online });
  const weeks = useQuery({ ...openWeeksQuery(person), enabled: online });
  const payers = useQuery({ ...payersQuery(person), enabled: online });
  const account = useQuery({
    queryKey: accountKey(person),
    queryFn: ({ signal }) => readAccount(signal),
    enabled: online,
  });
  const open = view.data?.status === "open_week" ? view.data : undefined;
  const starts = weeks.data?.map((week) => week.start_day) ?? [];
  const others = useQueries({
    queries: starts
      .filter((other) => other !== open?.week.start_day)
      .map((other) => ({
        ...weekViewQuery(person, other),
        enabled: online && !!open,
      })),
  }).flatMap(({ data }) => (data?.status === "open_week" ? [data] : []));
  return (
    <section aria-label="Week" className="p-0">
      <h1>Week</h1>
      <WeekSwitch starts={starts} selected={open?.week.start_day ?? start} />
      {view.isError && <p role="alert">Couldn’t load the week</p>}
      {!view.data && !view.isError && (
        <p className="text-ink-2">
          {online ? "Loading..." : "Unavailable offline"}
        </p>
      )}
      {view.data?.status === "no_open_week" && (
        <p className="text-ink-2">No week is planned</p>
      )}
      {open && (
        <>
          <p className="m-0 text-ink-2">
            {dayName(open.week.start_day)} to {dayName(open.week.end_day)}
          </p>
          <WeekCheck view={open} />
          <Approval view={open} />
          <ToBuy view={open} others={others} person={person} online={online} />
          {open.week.days.map((entry) => (
            <Day key={entry.day} view={open} entry={entry}>
              <DayDelivery
                person={person}
                online={online}
                view={open}
                entry={entry}
                payers={payers.data}
                account={account.data}
              />
            </Day>
          ))}
          <Prep view={open} others={others} person={person} online={online} />
        </>
      )}
    </section>
  );
}

function ToBuy({
  view,
  others,
  person,
  online,
}: {
  view: OpenWeekView;
  others: OpenWeekView[];
  person: number;
  online: boolean;
}) {
  const actions = prepActions(useQueryClient(), person);
  const confirm = useMutation({
    mutationFn: ({ food_id, undo }: { food_id: number; undo: boolean }) =>
      actions.foodBought(view.week.start_day, food_id, undo),
  });
  const groups = groupFoodPurchases(view.food_purchases);
  const elsewhere = others.flatMap(({ week, food_purchases }) => {
    const names = groupFoodPurchases(food_purchases)
      .filter(({ to_buy }) => to_buy.servings > 0)
      .map(({ name }) => name);
    return names.length ? [{ start: week.start_day, names }] : [];
  });
  if (!groups.length && !elsewhere.length) return null;
  return (
    <section aria-label="To buy" className="mt-5 border-t border-border pt-5">
      <h2 className="m-0">To buy</h2>
      <ul className="m-0 list-none p-0">
        {groups.map(({ food_id, name, to_buy, bought }) => (
          <li key={food_id} className="mt-2 [overflow-wrap:anywhere]">
            <h3 className="m-0">{name}</h3>
            {(
              [
                ["Got it", to_buy, false],
                ["Undo", bought, true],
              ] as const
            )
              .filter(([, totals]) => totals.servings > 0)
              .map(([label, totals, undo]) => (
                <div
                  key={label}
                  className="mt-1 flex flex-wrap items-center gap-2"
                >
                  <span>
                    {undo && "Bought · "}
                    {displayNumber(totals.servings)}{" "}
                    {totals.servings === 1 ? "serving" : "servings"}
                    {" · "}
                    {totals.days.map(dayName).join(", ")}
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    aria-label={`${label}: ${name}`}
                    disabled={!online || confirm.isPending}
                    onClick={() => confirm.mutate({ food_id, undo })}
                  >
                    {label}
                  </Button>
                </div>
              ))}
          </li>
        ))}
      </ul>
      {elsewhere.map(({ start, names }) => (
        <p key={start} className="m-0 mt-2 [overflow-wrap:anywhere]">
          <Link to="/week" search={{ start }}>
            Week of {dayName(start)}
          </Link>
          {": "}
          {names.join(", ")}
        </p>
      ))}
      {confirm.isError && <p role="alert">{prepFailureText(confirm.error)}</p>}
    </section>
  );
}

function WeekSwitch({
  starts,
  selected,
}: {
  starts: string[];
  selected: string | undefined;
}) {
  // Without another open week there is nowhere to switch to.
  if (starts.every((start) => start === selected)) return null;
  return (
    <nav aria-label="Open weeks" className="mb-3 flex flex-wrap gap-2">
      {starts.map((start) => (
        <Link
          key={start}
          to="/week"
          search={{ start }}
          replace
          aria-current={start === selected ? "page" : undefined}
          className={cn("button", start === selected && "font-semibold")}
        >
          {dayName(start)}
        </Link>
      ))}
    </nav>
  );
}

function WeekCheck({ view }: { view: OpenWeekView }) {
  if (view.check.status === "unavailable")
    return <p className="m-0 mt-1">Not checked: limits are not set</p>;
  return (
    <p className={cn("m-0 mt-1", !view.check.data.pass && "text-caution")}>
      {view.check.data.pass
        ? "Week passes its checks"
        : "Week fails its checks"}
    </p>
  );
}

function Approval({ view }: { view: OpenWeekView }) {
  const { question } = view.approval;
  const { state, closed } = view.week;
  return (
    <div className="mt-3">
      <p className="m-0">
        {closed
          ? `Week ended, ${approvalText[state].toLowerCase()}`
          : approvalText[state]}
      </p>
      {view.week.change_note && (
        <p className="m-0 mt-1 text-ink-2 [overflow-wrap:anywhere]">
          {view.week.change_note}
        </p>
      )}
      {question && (
        <Link
          to="/questions"
          search={{ question: question.id }}
          className="button mt-2"
        >
          Open approval question
        </Link>
      )}
    </div>
  );
}

function Day({
  view,
  entry,
  children,
}: {
  view: OpenWeekView;
  entry: OpenWeekView["week"]["days"][number];
  children: ReactNode;
}) {
  const check =
    view.check.status === "available"
      ? view.check.data.days.find((day) => day.day === entry.day)
      : undefined;
  const limits =
    view.check.status === "available" ? view.check.data.limits : undefined;
  const orders =
    view.check.status === "available"
      ? view.check.data.orders.filter((order) => order.day === entry.day)
      : [];
  const plan = view.day_plans.find((day) => day.day === entry.day)?.plan;
  const intents = view.order_intents.filter((item) => item.day === entry.day);
  const budget = budgetText[entry.budget_use];
  return (
    <section id={entry.day} className="mt-5 border-t border-border pt-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0">{dayName(entry.day)}</h2>
        {(check || entry.free) && (
          <Badge>{statusText[check?.status ?? "free"]}</Badge>
        )}
      </div>
      {check?.totals && limits && (
        <p className="m-0 mt-2 text-step--1 text-ink-2">
          {`Protein ${displayNumber(check.totals.protein_g)} g of ${displayNumber(limits.protein_floor_g)} g min, calories ${displayNumber(check.totals.kcal)} of ${displayNumber(limits.kcal_ceiling)} max`}
        </p>
      )}
      {check?.alternate_totals && (
        <p className="m-0 mt-1 text-step--1 text-ink-2">
          {`With lunch at its share: protein ${displayNumber(check.alternate_totals.protein_g)} g, calories ${displayNumber(check.alternate_totals.kcal)}`}
        </p>
      )}
      {check?.reasons.map((reason) => (
        <p key={reason} className="m-0 mt-1 text-caution">
          {reasonText[reason] ?? words(reason)}
        </p>
      ))}
      {orders.map((order, position) => (
        <p
          // Two order lines can share a reason and name on one day.
          key={`${position}:${order.reason}:${order.name}`}
          className="m-0 mt-1 text-caution"
        >
          {`${reasonText[order.reason] ?? words(order.reason)}: ${order.name}`}
        </p>
      ))}
      {budget && (
        <p className="m-0 mt-1 text-step--1 text-ink-2">Budget: {budget}</p>
      )}
      {!plan && entry.day < view.today && (
        <p className="m-0 mt-2 text-ink-2">Past day</p>
      )}
      {(plan?.slots ?? []).map((slot) => {
        const items = (plan?.planned_items ?? []).filter(
          (item) => item.position === slot.position,
        );
        return (
          <div key={slot.position} className="mt-3">
            <h3 className="m-0">{slot.name}</h3>
            {items.length === 0 && (
              <p className="m-0 text-ink-2">Nothing planned</p>
            )}
            {items.map((item) => (
              <p
                key={item.id}
                className="m-0 flex items-start justify-between gap-3 [overflow-wrap:anywhere]"
              >
                {itemName(item)}
                {item.proposal && (
                  <Badge>
                    {item.purchase === "to_buy"
                      ? "Not bought yet"
                      : "Not cooked yet"}
                  </Badge>
                )}
                {item.state !== "planned" && <Badge>{words(item.state)}</Badge>}
              </p>
            ))}
          </div>
        );
      })}
      {intents.map((intent) => (
        <Intent key={intent.id} intent={intent} />
      ))}
      {children}
    </section>
  );
}

function Intent({ intent }: { intent: OrderIntent }) {
  return (
    <p className="m-0 mt-3 text-step--1 text-ink-2 [overflow-wrap:anywhere]">
      {`${words(intent.purpose)} order from ${intent.payer}, ${intent.window.start} to ${intent.window.end}, estimate ${formatPrice(intent.estimate_cents)}, ${words(intent.state).toLowerCase()}`}
    </p>
  );
}
