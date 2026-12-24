import { Check, ChevronRight, Minus, Plus } from "lucide-react";
import { RadioGroup } from "radix-ui";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { LoadUnit, SetRow } from "./health-api.ts";
import {
  changeRow,
  FINISH_PAGE,
  filledSet,
  type GuidePage,
  type GuideRow,
  isBodyweight,
  isLoadRange,
  lastSetText,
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
  type SetValues,
  sameSetValues,
  setValues,
  stepped,
  withRir,
} from "./workout-guide.ts";
import { useRemaining } from "./workout-guide-pages.tsx";

type SavedSet = SavedWorkout["sets"][number];

/** What was typed into an open row, over what it opened with. */
export type SetDraft = {
  input?: { reps: string; load: string };
  rir?: number;
};

/** The saved set open on this page to be changed, and what was typed into each. */
export type SetChanges = {
  open: string | null;
  drafts: Readonly<Record<string, SetDraft>>;
  /** The set just saved or cancelled, whose quiet row takes focus. */
  closed: string | null;
  start: (id: string) => void;
  type: (id: string, draft: SetDraft) => void;
  leave: () => void;
};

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
    | { kind: "change"; row: string; id: string }
    | null;
  changes: SetChanges;
  /** A save is in flight, the only time a change cannot be cancelled. */
  saving: boolean;
  save: (row: string, id: string, values: SetValues) => void;
  cancel: (id: string) => void;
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
  changes,
  saving,
  save,
  cancel,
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
          changes={changes}
          saving={saving}
          save={(id, values) => save(row.key, id, values)}
          cancel={cancel}
        />,
      );
    }
  });
  const complete = rounds.every((round) =>
    round.every((row) => row.marked && row.state !== "open"),
  );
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

const range = /(\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?)/;

/** A written phrase, which may wrap; a number or range with a short unit may not. */
const isProse = (text: string) =>
  /\s/.test(text.trim()) &&
  !/^(pin\s*)?\d+(\.\d+)?(\s*[-–]\s*\d+(\.\d+)?)?\s*[a-z]{0,4}$/i.test(
    text.trim(),
  );

/** Every cell showing the plan's text, so that a phrase wraps and a range in it does not. */
function PlanCell({
  text,
  words,
  children,
}: {
  text: string;
  words?: boolean;
  children: (shown: ReactNode) => ReactNode;
}) {
  const prose = isProse(text);
  // Only a phrase can wrap. Splitting on the captured range puts the ranges at the odd places.
  const shown = (prose ? text.split(range) : [text]).map((part, index) =>
    index % 2 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place
      <span key={index} className="guide-range">
        {part}
      </span>
    ) : (
      part
    ),
  );
  return (
    <span
      className={words ? "guide-cell guide-words" : "guide-cell"}
      data-prose={prose || undefined}
    >
      {children(shown)}
    </span>
  );
}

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
    return (
      <PlanCell text={none} words>
        {(shown) => shown}
      </PlanCell>
    );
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
  reps: string | number;
  unit: boolean;
  rir: string | undefined;
}) {
  return (
    <>
      {first}
      {load}
      <PlanCell text={String(reps)}>
        {(shown) => (
          <>
            <b>{shown}</b> {unit && <small>reps</small>}
          </>
        )}
      </PlanCell>
      <PlanCell text={rir ?? ""}>
        {(shown) =>
          rir && (
            <>
              <small>RIR</small> <b>{shown}</b>
            </>
          )
        }
      </PlanCell>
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
  changes: SetChanges;
  saving: boolean;
  save: (id: string, values: SetValues) => void;
  cancel: (id: string) => void;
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
  changes,
  saving,
  save,
  cancel,
}: RowProps) {
  const [typedNew, setTypedNew] = useState<SetDraft>({});
  const { movement, marked, state } = row;
  const element = useRef<HTMLLIElement>(null);
  const closed =
    changes.closed !== null && changes.closed === marked?.client_set_id;
  useEffect(() => {
    if (closed) element.current?.focus();
  }, [closed]);
  const number = row.setIndex + 1;
  const name = `${movement.name} set ${number}`;
  const first = several ? (
    <span className="guide-name">{movement.name}</span>
  ) : (
    <span className="guide-nth">{number}</span>
  );
  const item = {
    ref: element,
    "data-row": row.key,
    tabIndex: -1,
    "aria-label": name,
  };
  if (marked && state !== "open") {
    const id = marked.client_set_id ?? "";
    const cells = (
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
    );
    return (
      <li {...item} className="guide-row guide-saved">
        {id ? (
          <button
            type="button"
            className="guide-cells"
            // A failed Undo's retry must not be reachable through this row.
            disabled={locked || failed}
            onClick={() => {
              element.current?.focus({ preventScroll: true });
              changes.start(id);
            }}
          >
            <span className="sr-only">Change {name}</span>
            {cells}
          </button>
        ) : (
          <div className="guide-cells">{cells}</div>
        )}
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
  const changing = marked?.client_set_id ?? null;
  const draft = changing ? (changes.drafts[changing] ?? {}) : typedNew;
  const setDraft = (next: SetDraft) =>
    changing ? changes.type(changing, next) : setTypedNew(next);
  const filled = marked
    ? changeRow(movement, marked, fallbackUnit)
    : filledSet(row, sets, fallbackUnit);
  const typed = { ...filled, ...draft.input };
  const values = draft.rir === undefined ? typed : withRir(typed, draft.rir);
  // Only nothing stored hides the load of a set being changed.
  const load = openLoad(movement.load, filled.load, values);
  const { rir_low: low, rir_high: high } = values.kept;
  // A stored range is not one of the choices, so it shows none.
  const rir =
    low !== null && low !== undefined && low === high
      ? String(Math.min(low, RIR_CHOICES[RIR_CHOICES.length - 1] ?? low))
      : "";
  const last = movement.last?.sets[row.position];
  const lastText = last && lastSetText(last);
  const change = (field: "reps" | "load", value: string) =>
    setDraft({
      ...draft,
      input: { reps: values.reps, load: values.load, [field]: value },
    });
  return (
    <li {...item} className="guide-row guide-open">
      <form
        data-failed={failed || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (locked || failed) return;
          if (!marked || !changing) return done(load.saved);
          const next = setValues(load.saved);
          if (sameSetValues(marked, next)) cancel(changing);
          else save(changing, next);
        }}
      >
        <p className="guide-lead">
          <span className="guide-nth">{number}</span>
          <b>
            {several
              ? movement.name
              : `${changing ? "Change set" : "Set"} ${number}`}
          </b>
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
              value={rir}
              disabled={locked || failed}
              onValueChange={(value) =>
                setDraft({ ...draft, rir: Number(value) })
              }
            >
              {RIR_CHOICES.map((choice) => (
                <RadioGroup.Item key={choice} value={String(choice)}>
                  {rirLabel(choice)}
                </RadioGroup.Item>
              ))}
            </RadioGroup.Root>
          </div>
        )}
        <div className="guide-save">
          {changing && (
            <button
              type="button"
              className="guide-cancel"
              disabled={saving}
              onClick={() => cancel(changing)}
            >
              Cancel
            </button>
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
              {changing ? `Save set ${number}` : `Set ${number} done`}
            </button>
          )}
        </div>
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
  // The figure font's tabular digit and point, in ems. An empty field takes any width that keeps full size.
  const digits = value.replace(/\D/g, "").length;
  const ems = digits * 0.498 + (value.length - digits) * 0.223 || 0.5;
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
          style={{ "--ems": ems } as CSSProperties}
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
