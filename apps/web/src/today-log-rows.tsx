import { useMutation } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  type BodyUnits,
  formatBodyWeight,
  type MeasurementDraft,
  weightDraftKg,
  weightInput,
  weightUnit,
} from "./body-units.ts";
import { EatingOutSwitch } from "./eating-out.tsx";
import { loggedByReference } from "./food-api.ts";
import { Button, cn } from "./shared/ui/index.ts";
import { press } from "./slots.tsx";
import {
  changeIntake,
  changeWeight,
  displayNumber,
  type Intake,
  intakeChanges,
  intakeTagChanges,
  kcalRangeText,
  nutrientLabels,
  nutrients,
  sourceName,
  type Weight,
} from "./today-api.ts";

export const row =
  "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 border-b border-border py-3 [overflow-wrap:anywhere]";
const meta = "block text-step--1 text-ink-2";
const timeOf = (stamp: string, timezone: string) =>
  new Date(stamp).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    timeZone: timezone,
    timeZoneName: "short",
  });

export function IntakeEntry({
  entry,
  timezone,
  online,
  refresh,
}: {
  entry: Intake;
  timezone: string;
  online: boolean;
  refresh: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const mutation = useMutation({
    networkMode: "always",
    mutationFn: async (changes: Record<string, unknown> | undefined) => {
      if (!online || !navigator.onLine) throw new Error("Offline");
      await changeIntake(entry.id, changes);
    },
    onSuccess: async () => {
      setEditing(false);
      await refresh();
    },
  });
  const name = entry.name ?? "Food";
  const range = kcalRangeText(entry.kcal_low, entry.kcal_high);
  return (
    <li className={row}>
      <div>
        <strong>{name}</strong>
        <span className={meta}>
          {timeOf(entry.eaten_at, timezone)} · {entry.provenance}
          {entry.source && ` · ${sourceName(entry.source)}`}
          {entry.eating_out && " · Eating out"}
        </span>
      </div>
      <div className="numeric text-right whitespace-nowrap">
        {entry.kcal === null ? "Unknown" : `${displayNumber(entry.kcal)} kcal`}
        {range && <span className={meta}>{range}</span>}
        <span className={meta}>
          {entry.protein_g === null
            ? "Protein unknown"
            : `${displayNumber(entry.protein_g)} g protein`}
        </span>
      </div>
      <RowActions
        label={entry.name ?? "food"}
        disabled={!online || mutation.isPending}
        edit={() => setEditing(true)}
        remove={() => mutation.mutate(undefined)}
      />
      {mutation.isError && (
        <p role="alert" className="col-span-full m-0">
          Couldn’t update entry
        </p>
      )}
      {editing && (
        <div className="col-span-full">
          <IntakeForm
            entry={entry}
            disabled={!online || mutation.isPending}
            save={(changes) => mutation.mutate(changes)}
            cancel={() => setEditing(false)}
          />
        </div>
      )}
    </li>
  );
}

function RowActions({
  label,
  disabled,
  edit,
  remove,
}: {
  label: string;
  disabled: boolean;
  edit: () => void;
  remove: () => void;
}) {
  return (
    <div className="flex">
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Edit ${label}`}
        className={press}
        disabled={disabled}
        onClick={edit}
      >
        <Pencil />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Delete ${label}`}
        className={press}
        disabled={disabled}
        onClick={remove}
      >
        <Trash2 />
      </Button>
    </div>
  );
}

function IntakeForm({
  entry,
  disabled,
  save,
  cancel,
}: {
  entry: Intake;
  disabled: boolean;
  save: (changes: Record<string, unknown>) => void;
  cancel: () => void;
}) {
  const [original] = useState(entry);
  const reference = loggedByReference(original);
  const [values, setValues] = useState(() =>
    Object.fromEntries(
      nutrients.map((key) => [
        key,
        original[key] === null ? "" : String(original[key]),
      ]),
    ),
  );
  const [servings, setServings] = useState(String(original.servings ?? 1));
  const servingsChanged = Number(servings) !== original.servings;
  const [eatingOut, setEatingOut] = useState(original.eating_out);
  const [postedMenu, setPostedMenu] = useState(original.kcal_basis === "menu");
  const canSetMenu =
    !reference && entry.can_tag_eating_out === true && values.kcal !== "";
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const changes = reference
          ? {
              ...intakeTagChanges(original, eatingOut),
              ...(servingsChanged ? { servings: Number(servings) } : {}),
            }
          : intakeChanges(
              original,
              values,
              eatingOut,
              canSetMenu ? postedMenu : undefined,
            );
        if (Object.keys(changes).length === 0) cancel();
        else save(changes);
      }}
    >
      <fieldset disabled={disabled}>
        <legend>Edit {entry.name ?? "food"}</legend>
        <EatingOutSwitch
          checked={eatingOut}
          eligible={entry.can_tag_eating_out === true}
          onChange={setEatingOut}
        />
        {reference ? (
          <label>
            Servings
            <input
              type="number"
              min={servingsChanged ? "0.01" : undefined}
              step="any"
              required
              value={servings}
              onChange={(event) => setServings(event.target.value)}
            />
          </label>
        ) : (
          nutrients.map((key) => (
            <label key={key}>
              {nutrientLabels[key]}
              <input
                type="number"
                min="0"
                step="any"
                value={values[key]}
                onChange={(event) =>
                  setValues({ ...values, [key]: event.target.value })
                }
              />
            </label>
          ))
        )}
        {!reference && (
          <label
            className={cn(
              "flex items-center gap-2 text-sm",
              !canSetMenu && "invisible",
            )}
          >
            <input
              type="checkbox"
              data-slot="checkbox"
              className="size-4 shrink-0 accent-accent"
              checked={canSetMenu && postedMenu}
              onChange={(event) => setPostedMenu(event.target.checked)}
            />
            Posted menu kcal
          </label>
        )}
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" className={press} disabled={disabled}>
          Save
        </Button>
        <Button
          type="button"
          variant="ghost"
          className={press}
          onClick={cancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function WeightEntry({
  entry,
  timezone,
  online,
  refresh,
  units,
}: {
  entry: Weight;
  units: BodyUnits;
  timezone: string;
  online: boolean;
  refresh: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<
    MeasurementDraft & { originalKg: number }
  >();
  const mutation = useMutation({
    networkMode: "always",
    mutationFn: async (changes: Record<string, unknown> | undefined) => {
      if (!online || !navigator.onLine) throw new Error("Offline");
      await changeWeight(entry.id, changes);
    },
    onSuccess: async () => {
      setDraft(undefined);
      await refresh();
    },
  });
  const label = `${formatBodyWeight(entry.weight_kg, units)} ${weightUnit(units)}`;
  return (
    <li className={row}>
      <div>
        <strong>{label}</strong>
        <span className={meta}>
          <time dateTime={entry.measured_at}>
            {timeOf(entry.measured_at, timezone)}
          </time>
          {entry.source && ` · ${sourceName(entry.source)}`}
        </span>
      </div>
      <span />
      <RowActions
        label={label}
        disabled={!online || mutation.isPending}
        edit={() => {
          setDraft({
            text: weightInput(entry.weight_kg, units),
            units,
            originalKg: entry.weight_kg,
          });
        }}
        remove={() => mutation.mutate(undefined)}
      />
      {mutation.isError && (
        <p role="alert" className="col-span-full m-0">
          Couldn’t update entry
        </p>
      )}
      {draft && (
        <form
          className="col-span-full"
          onSubmit={(event) => {
            event.preventDefault();
            const weight_kg = weightDraftKg(draft, draft.originalKg);
            if (weight_kg === draft.originalKg) setDraft(undefined);
            else mutation.mutate({ weight_kg });
          }}
        >
          <label>
            Weight ({weightUnit(draft.units)})
            <input
              type="number"
              min={
                draft.text === weightInput(draft.originalKg, draft.units)
                  ? undefined
                  : "0.01"
              }
              step="any"
              required
              value={draft.text}
              disabled={!online || mutation.isPending}
              onChange={(event) =>
                setDraft({ ...draft, text: event.target.value })
              }
            />
          </label>
          <div className="flex gap-2">
            <Button
              type="submit"
              className={press}
              disabled={!online || mutation.isPending}
            >
              Save
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={press}
              onClick={() => setDraft(undefined)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}
