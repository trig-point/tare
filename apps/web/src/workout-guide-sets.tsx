import { Check, ChevronRight, Minus, Plus } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { type CSSProperties, type ReactNode, useId, useState } from "react";
import type { LoadUnit, SetRow } from "./health-api.ts";
import {
  FINISH_PAGE,
  filledSet,
  type GuidePage,
  type GuideRow,
  isBodyweight,
  isLoadRange,
  MAX_SET_VALUE,
  openLoad,
  pageTitle,
  prescribedSet,
  RIR_CHOICES,
  restOnSave,
  restText,
  rirLabel,
  roundRest,
  type SavedWorkout,
  stepped,
  withRir,
} from "./workout-guide.ts";
import { useRemaining } from "./workout-guide-pages.tsx";

type SavedSet = SavedWorkout["sets"][number];

export type GuideSetsProps = {
  page: GuidePage;
  next: GuidePage | undefined;
  sets: ReadonlyMap<string, SavedWorkout["sets"]>;
  /** The page's rows from guideRounds, read once for these and the picture. */
  rounds: GuideRow[][];
  pick: (row: string) => void;
  fallbackUnit: LoadUnit;
  failed:
    | { kind: "done"; row: string }
    | { kind: "undo"; row: string; id: string }
    | null;
  locked: boolean;
  retryLocked: boolean;
  rest: { end: number; total: number; row: string | undefined } | null;
  done: (row: string, input: SetRow, rest: number | null) => void;
  undo: (row: string, id: string) => void;
  retry: () => void;
  forward: () => void;
};

/** One exercise page's sets as rows, with the rest between the rounds. */
export function GuideSets({
  page,
  next,
  sets,
  rounds,
  pick,
  fallbackUnit,
  failed,
  locked,
  retryLocked,
  rest,
  done,
  undo,
  retry,
  forward,
}: GuideSetsProps) {
  const several = page.movements.length > 1;
  const resting = rest
    ? rounds.findIndex((round) => round.some((row) => row.key === rest.row))
    : -1;
  const countdown = (trailing: boolean) =>
    rest && <Countdown end={rest.end} total={rest.total} trailing={trailing} />;
  const items: ReactNode[] = [];
  rounds.forEach((round, index) => {
    const before = rounds[index - 1];
    const planned = before ? roundRest(before) : 0;
    const chip =
      before && resting === index - 1
        ? countdown(false)
        : planned > 0 && (
            <span className="guide-chip">Rest {restText(planned)}</span>
          );
    if (several || chip)
      items.push(
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: a round is its number
          key={`gap-${index}`}
          className="guide-gap"
          data-headed={several || undefined}
        >
          {several && <b>Round {index + 1}</b>}
          {chip}
        </li>,
      );
    for (const row of round) {
      const retrying = failed
        ? failed.kind === "done"
          ? failed.row === row.key
          : failed.id === row.marked?.client_set_id
        : false;
      items.push(
        <Row
          key={row.marked?.client_set_id ?? row.key}
          row={row}
          several={several}
          sets={sets.get(row.exercise) ?? []}
          fallbackUnit={fallbackUnit}
          locked={retrying ? retryLocked : locked}
          failed={retrying}
          pick={() => pick(row.key)}
          done={(input) => done(row.key, input, restOnSave(rounds, row))}
          undo={(id) => undo(row.key, id)}
          retry={retry}
        />,
      );
    }
  });
  const complete = rounds.every((round) => round.every((row) => row.marked));
  return (
    <ol className="guide-sets" data-several={several || undefined}>
      {items}
      {resting >= 0 && resting === rounds.length - 1 && countdown(true)}
      {complete && next && (
        <li className="guide-finished">
          <button type="button" className="guide-primary" onClick={forward}>
            {next.key === FINISH_PAGE ? (
              "Finish"
            ) : (
              <>
                <span>
                  <small>Next</small>
                  {pageTitle(next)}
                </span>
                <ChevronRight aria-hidden="true" />
              </>
            )}
          </button>
        </li>
      )}
    </ol>
  );
}

/** Its own component, so only it redraws each second. A trailing one shows only while running. */
function Countdown({
  end,
  total,
  trailing,
}: {
  end: number;
  total: number;
  trailing: boolean;
}) {
  const remaining = useRemaining(end);
  if (!remaining)
    return trailing ? null : <b className="guide-over">Rest done</b>;
  const chip = (
    <span
      className="guide-chip"
      data-running
      style={{ "--share": Math.min(1, remaining / total) } as CSSProperties}
    >
      <i>{restText(remaining)}</i>
    </span>
  );
  return trailing ? <li className="guide-gap">{chip}</li> : chip;
}

const amount = (load: number, unit: string | null) =>
  unit === "pin" ? `pin ${load}` : unit ? `${load} ${unit}` : String(load);

function LoadCell({
  load,
  unit,
  none,
}: {
  load: string | number | null;
  unit: string | null;
  none: string;
}) {
  if (load === null || load === "")
    return <span className="guide-cell guide-words">{none}</span>;
  return (
    <span className="guide-cell">
      {unit === "pin" ? (
        <>
          <small>pin</small> <b>{load}</b>
        </>
      ) : (
        <>
          <b>{load}</b> <small>{unit}</small>
        </>
      )}
    </span>
  );
}

function Cells({
  first,
  load,
  reps,
  unit,
  rir,
}: {
  first: ReactNode;
  load: ReactNode;
  reps: ReactNode;
  unit: boolean;
  rir: string | undefined;
}) {
  return (
    <>
      {first}
      {load}
      <span className="guide-cell">
        <b>{reps}</b> {unit && <small>reps</small>}
      </span>
      <span className="guide-cell">
        {rir && (
          <>
            <small>RIR</small> <b>{rir}</b>
          </>
        )}
      </span>
    </>
  );
}

function savedRir({ rir_low: low, rir_high: high }: SavedSet) {
  if (low === null || high === null) return undefined;
  return low === high ? rirLabel(low) : `${low}-${high}`;
}

type RowProps = {
  row: GuideRow;
  several: boolean;
  sets: SavedWorkout["sets"];
  fallbackUnit: LoadUnit;
  locked: boolean;
  failed: boolean;
  pick: () => void;
  done: (input: SetRow) => void;
  undo: (id: string) => void;
  retry: () => void;
};

/** One set. It holds what was typed, so it is keyed by the set it stands for. */
function Row({
  row,
  several,
  sets,
  fallbackUnit,
  locked,
  failed,
  pick,
  done,
  undo,
  retry,
}: RowProps) {
  const [input, setInput] = useState<{ reps: string; load: string } | null>(
    null,
  );
  const [chosenRir, setChosenRir] = useState<number | null>(null);
  const { movement, marked, state } = row;
  const number = row.setIndex + 1;
  const name = `${movement.name} set ${number}`;
  const first = several ? (
    <span className="guide-name">{movement.name}</span>
  ) : (
    <span className="guide-nth">{number}</span>
  );
  const item = {
    "data-row": row.key,
    tabIndex: -1,
    "aria-label": name,
  };
  if (marked) {
    const id = marked.client_set_id ?? "";
    return (
      <li {...item} className="guide-row guide-saved">
        <div className="guide-cells">
          <Cells
            first={first}
            load={
              <LoadCell
                load={marked.load}
                unit={marked.load_unit}
                none={
                  isBodyweight(movement.load)
                    ? "Bodyweight"
                    : movement.load
                      ? "No load"
                      : ""
                }
              />
            }
            reps={marked.reps ?? "?"}
            unit
            rir={savedRir(marked)}
          />
        </div>
        {failed ? (
          <button
            type="button"
            className="guide-tick"
            disabled={locked}
            onClick={retry}
          >
            Retry
          </button>
        ) : (
          <button
            type="button"
            className="guide-tick"
            aria-label={`Undo ${name}`}
            disabled={locked}
            onClick={() => undo(id)}
          >
            <Check aria-hidden="true" />
            <small>Undo</small>
          </button>
        )}
      </li>
    );
  }
  if (state === "later") {
    const planned = prescribedSet(movement, fallbackUnit);
    const cells = (
      <>
        <Cells
          first={first}
          load={
            <LoadCell
              // A later row shows the plan, so a range stays a range.
              load={isLoadRange(movement.load) ? "" : planned.load}
              unit={planned.load_unit}
              none={movement.load ?? ""}
            />
          }
          reps={movement.reps}
          unit={/^\d+(\s*[-–]\s*\d+)?$/.test(movement.reps.trim())}
          rir={movement.rir}
        />
        <span className="guide-ring" aria-hidden="true" />
      </>
    );
    return (
      <li {...item} className="guide-row guide-later">
        {row.ready ? (
          <button
            type="button"
            className="guide-cells"
            aria-label={`Open ${name}`}
            disabled={locked}
            onClick={(event) => {
              event.currentTarget.closest("li")?.focus({ preventScroll: true });
              pick();
            }}
          >
            {cells}
          </button>
        ) : (
          <div className="guide-cells">{cells}</div>
        )}
      </li>
    );
  }
  const filled = filledSet(row, sets, fallbackUnit);
  const typed = { ...filled, ...input };
  const values = chosenRir === null ? typed : withRir(typed, chosenRir);
  const load = openLoad(movement.load, filled.load, values);
  const last = movement.last?.sets[row.position];
  const lastText =
    last &&
    [
      last.reps === null ? "" : String(last.reps),
      last.load === null ? "" : `@ ${amount(last.load, last.load_unit)}`,
    ]
      .filter(Boolean)
      .join(" ");
  const change = (field: "reps" | "load", value: string) =>
    setInput({ reps: values.reps, load: values.load, [field]: value });
  return (
    <li {...item} className="guide-row guide-open">
      <form
        data-failed={failed || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (!locked && !failed) done(load.saved);
        }}
      >
        <p className="guide-lead">
          <span className="guide-nth">{number}</span>
          <b>{several ? movement.name : `Set ${number}`}</b>
          {lastText && <span className="guide-last">Last {lastText}</span>}
        </p>
        <div className="guide-steppers">
          {!load.hidden && (
            <Stepper
              label={values.load_unit}
              name={`load, ${name}`}
              value={values.load}
              step="any"
              inputMode="decimal"
              disabled={locked || failed}
              change={(value) => change("load", value)}
              nudge={(by) =>
                change("load", stepped(values.load, values.load_unit, by))
              }
            />
          )}
          <Stepper
            label="reps"
            name={`reps, ${name}`}
            value={values.reps}
            inputMode="numeric"
            disabled={locked || failed}
            change={(value) => change("reps", value)}
            nudge={(by) => change("reps", stepped(values.reps, "reps", by))}
          />
        </div>
        {values.kept.set_type !== "warmup" && (
          <div className="guide-rir">
            <span aria-hidden="true">RIR</span>
            <RadioGroup.Root
              aria-label="Reps in reserve"
              orientation="horizontal"
              value={String(values.kept.rir_low ?? "")}
              disabled={locked || failed}
              onValueChange={(value) => setChosenRir(Number(value))}
            >
              {RIR_CHOICES.map((choice) => (
                <RadioGroup.Item key={choice} value={String(choice)}>
                  {rirLabel(choice)}
                </RadioGroup.Item>
              ))}
            </RadioGroup.Root>
          </div>
        )}
        {failed ? (
          <button
            type="button"
            className="guide-primary"
            disabled={locked}
            onClick={retry}
          >
            Retry
          </button>
        ) : (
          <button type="submit" className="guide-primary" disabled={locked}>
            <Check aria-hidden="true" />
            Set {number} done
          </button>
        )}
      </form>
    </li>
  );
}

function Stepper({
  label,
  name,
  value,
  step,
  inputMode,
  disabled,
  change,
  nudge,
}: {
  label: string;
  name: string;
  value: string;
  step?: "any";
  inputMode: "numeric" | "decimal";
  disabled: boolean;
  change: (value: string) => void;
  nudge: (by: -1 | 1) => void;
}) {
  const id = useId();
  return (
    <div className="guide-stepper">
      <button
        type="button"
        aria-label={`Less ${name}`}
        disabled={disabled}
        onClick={() => nudge(-1)}
      >
        <Minus aria-hidden="true" />
      </button>
      <label htmlFor={id}>
        <input
          id={id}
          type="number"
          aria-label={label === "reps" ? name : `${name}, in ${label}`}
          inputMode={inputMode}
          min="0"
          max={MAX_SET_VALUE}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(event) => change(event.target.value)}
        />
        <span>{label}</span>
      </label>
      <button
        type="button"
        aria-label={`More ${name}`}
        disabled={disabled}
        onClick={() => nudge(1)}
      >
        <Plus aria-hidden="true" />
      </button>
    </div>
  );
}
