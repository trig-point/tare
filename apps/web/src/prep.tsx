import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { dayName } from "./goals-api.ts";
import {
  type DiscardStep,
  discardStep,
  movableSlots,
  prepActions,
  prepFailureText,
  slotKey,
} from "./prep-api.ts";
import { RecipeMethod } from "./recipe-method.tsx";
import { Button } from "./shared/ui/index.ts";
import {
  type Batch,
  type Container,
  type OpenWeekView,
  weekViewQuery,
} from "./week-api.ts";

type Slot = {
  day: string;
  position: number;
  label: string;
  start: number;
  ended: boolean;
};
type Shared = {
  slots: Slot[];
  placements: Map<number, { day: string; start: number }>;
  today: string;
  person: number;
  online: boolean;
};

const stateText = {
  planned_prep: "Planned",
  fridge: "Fridge",
  frozen: "Frozen",
  eaten: "Eaten",
  discarded: "Discarded",
};

type PrepProps = {
  view: OpenWeekView;
  starts: string[];
  person: number;
  online: boolean;
};

export function Prep(props: PrepProps) {
  if (props.view.batches.length === 0) return null;
  return <PrepSection {...props} />;
}

function PrepSection({ view, starts, person, online }: PrepProps) {
  // A container can move into any open week, not just the one on screen.
  const others = useQueries({
    queries: starts
      .filter((start) => start !== view.week.start_day)
      .map((start) => ({ ...weekViewQuery(person, start), enabled: online })),
  });
  const plans = [
    view,
    ...others.flatMap(({ data }) =>
      data?.status === "open_week" ? [data] : [],
    ),
  ]
    .sort((left, right) =>
      left.week.start_day.localeCompare(right.week.start_day),
    )
    .flatMap(({ day_plans }) => day_plans);
  const slots = plans.flatMap(({ day, plan }) =>
    (plan?.slots ?? []).map((slot) => ({
      day,
      position: slot.position,
      label: `${dayName(day)} ${slot.name}`,
      start: slot.start_minute,
      // A missing budget row counts as open; the engine still refuses a late move.
      ended:
        plan?.budgets.slots.find((budget) => budget.position === slot.position)
          ?.ended ?? false,
    })),
  );
  const placements = new Map(
    plans.flatMap(({ day, plan }) =>
      (plan?.planned_items ?? []).flatMap((item) => {
        const slot = plan?.slots.find(
          ({ position }) => position === item.position,
        );
        return slot
          ? [[item.id, { day, start: slot.start_minute }] as const]
          : [];
      }),
    ),
  );
  return (
    <section aria-label="Prep" className="mt-5 border-t border-border pt-5">
      <h2 className="m-0">Prep</h2>
      {view.batches.map((batch) => (
        <BatchPrep
          key={batch.id}
          batch={batch}
          slots={slots}
          placements={placements}
          today={view.today}
          person={person}
          online={online}
        />
      ))}
    </section>
  );
}

function BatchPrep({ batch, ...shared }: { batch: Batch } & Shared) {
  const actions = prepActions(useQueryClient(), shared.person);
  const prep = useMutation({
    async mutationFn(action: "buy" | "prep" | { undo: number }) {
      if (action === "prep") return actions.markPrepped(batch.id);
      if (action === "buy") await actions.markBought(batch.id);
      else await actions.undoBought(action.undo);
      return null;
    },
  });
  const hasPlanned = batch.containers.some(
    ({ state }) => state === "planned_prep",
  );
  const canBuy = hasPlanned && batch.step === "planned";
  const disabled = !shared.online || prep.isPending;
  const purchase = batch.step === "bought" ? batch.bought : null;
  return (
    <div className="mt-3">
      <h3 className="m-0">{batch.recipe_name}</h3>
      <p className="m-0 text-step--1 text-ink-2">
        {batch.slot}, prep {dayName(batch.prep_day)}
      </p>
      <ul className="m-0 mt-2 list-none p-0">
        {batch.inputs.map((input) => (
          <li key={input.position} className="[overflow-wrap:anywhere]">
            {`${input.amount} ${input.food_name}`}
            {input.note && (
              <span className="text-ink-2">{`, ${input.note}`}</span>
            )}
          </li>
        ))}
      </ul>
      <RecipeMethod {...batch} />
      {(canBuy || purchase) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {canBuy && (
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => prep.mutate("buy")}
            >
              Got the groceries
            </Button>
          )}
          {hasPlanned && purchase && (
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => prep.mutate("prep")}
            >
              Mark prepped
            </Button>
          )}
          {purchase && (
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => prep.mutate({ undo: purchase.id })}
            >
              Undo
            </Button>
          )}
        </div>
      )}
      {prep.isError && <Failure error={prep.error} />}
      {prep.data?.map((item) => (
        <p key={item.position} className="m-0 mt-1 text-step--1 text-ink-2">
          {`Not taken from pantry: ${item.text}`}
        </p>
      ))}
      <ul className="m-0 mt-2 list-none p-0">
        {batch.containers.map((container) => (
          <ContainerRow key={container.id} container={container} {...shared} />
        ))}
      </ul>
    </div>
  );
}

function ContainerRow({
  container,
  slots,
  placements,
  today,
  person,
  online,
}: { container: Container } & Shared) {
  const actions = prepActions(useQueryClient(), person);
  const [target, setTarget] = useState("");
  const [step, setStep] = useState<DiscardStep>("idle");
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
  });
  const offered = movableSlots(
    slots,
    container,
    today,
    placements.get(container.planned_item_id ?? 0),
  );
  const chosen = offered.find((slot) => slotKey(slot) === target);
  const busy = !online || act.isPending;
  const press = (event: "discard" | "keep") => {
    const next = discardStep(step, event);
    setStep(next.step);
    if (next.write) act.mutate(() => actions.discard(container));
  };
  // Freezing clears the spoil-by and discarding keeps it, so only the fridge shows one.
  const fridge = container.state === "fridge";
  return (
    <li className="mt-2">
      <p className="m-0">
        {`Container ${container.number}: ${stateText[container.state]}`}
        {fridge &&
          container.spoil_by &&
          `, spoil by ${dayName(container.spoil_by)}`}
      </p>
      {fridge && step === "asking" && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <span>Discard this container?</span>
          <Button
            type="button"
            variant="secondary"
            onClick={() => press("keep")}
          >
            Keep
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => press("discard")}
          >
            Discard
          </Button>
        </div>
      )}
      {fridge && step === "idle" && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <select
            aria-label={`Move container ${container.number} to`}
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
            value={chosen ? target : ""}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">Move to</option>
            {offered.map((slot) => (
              <option key={slotKey(slot)} value={slotKey(slot)}>
                {slot.label}
              </option>
            ))}
          </select>
          <Button
            type="button"
            variant="secondary"
            disabled={busy || !chosen}
            onClick={() =>
              chosen && act.mutate(() => actions.move(container, chosen))
            }
          >
            Move
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => act.mutate(() => actions.freeze(container))}
          >
            Freeze
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => press("discard")}
          >
            Discard
          </Button>
        </div>
      )}
      {act.isError && <Failure error={act.error} />}
    </li>
  );
}

function Failure({ error }: { error: unknown }) {
  return (
    <p role="alert" className="m-0 mt-2 text-caution">
      {prepFailureText(error)}
    </p>
  );
}
