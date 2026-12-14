import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { dayName } from "./goals-api.ts";
import { prepActions, prepFailureText } from "./prep-api.ts";
import { Button } from "./shared/ui/index.ts";
import type { Batch, Container, OpenWeekView } from "./week-api.ts";

type Slot = { day: string; position: number; label: string };
type Shared = { slots: Slot[]; person: number; online: boolean };

const stateText = {
  planned_prep: "Planned",
  fridge: "Fridge",
  frozen: "Frozen",
  eaten: "Eaten",
  discarded: "Discarded",
};

export function Prep({
  view,
  person,
  online,
}: {
  view: OpenWeekView;
  person: number;
  online: boolean;
}) {
  if (view.batches.length === 0) return null;
  const slots = view.day_plans
    .filter(({ day }) => day >= view.today)
    .flatMap(({ day, plan }) =>
      (plan?.slots ?? []).map((slot) => ({
        day,
        position: slot.position,
        label: `${dayName(day)} ${slot.name}`,
      })),
    );
  return (
    <section aria-label="Prep" className="mt-5 border-t border-border pt-5">
      <h2 className="m-0">Prep</h2>
      {view.batches.map((batch) => (
        <BatchPrep
          key={batch.id}
          batch={batch}
          slots={slots}
          person={person}
          online={online}
        />
      ))}
    </section>
  );
}

function BatchPrep({ batch, ...shared }: { batch: Batch } & Shared) {
  const actions = prepActions(useQueryClient(), shared.person);
  const prep = useMutation({ mutationFn: () => actions.markPrepped(batch.id) });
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
      {batch.containers.some(({ state }) => state === "planned_prep") && (
        <Button
          type="button"
          variant="secondary"
          className="mt-2"
          disabled={!shared.online || prep.isPending}
          onClick={() => prep.mutate()}
        >
          Mark prepped
        </Button>
      )}
      {prep.isError && <Failure error={prep.error} />}
      {prep.data?.map((item) => (
        <p key={item.food_name} className="m-0 mt-1 text-step--1 text-ink-2">
          {`Not taken from pantry: ${item.food_name} (${item.reason.replaceAll("_", " ")})`}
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
  person,
  online,
}: { container: Container } & Shared) {
  const actions = prepActions(useQueryClient(), person);
  const [target, setTarget] = useState("");
  const act = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
  });
  const chosen = target === "" ? undefined : slots[Number(target)];
  const busy = !online || act.isPending;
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
      {fridge && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <select
            aria-label={`Move container ${container.number} to`}
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">Move to</option>
            {slots.map((slot, index) => (
              <option key={slot.label} value={index}>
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
            onClick={() => act.mutate(() => actions.discard(container))}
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
