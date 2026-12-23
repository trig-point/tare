import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiError, liveRefresh } from "./api.ts";
import { type BodyUnits, weightUnit } from "./body-units.ts";
import { type LoadUnit, setInput, setRow } from "./health-api.ts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Input,
} from "./shared/ui/index.ts";
import { scheduledWorkoutKey } from "./today-api.ts";
import {
  type CoachProposal,
  closeStaleGuide,
  DEFAULT_REST_SECONDS,
  decideGuide,
  discardGuide,
  followSet,
  guideChoices,
  guideClientId,
  guideRestAfterSave,
  lastSetsText,
  movementBlocks,
  newGuideSet,
  opensShort,
  type PlannedMovement,
  pendingGuideAction,
  prescribedSet,
  proposalChange,
  proposeGuide,
  publishRest,
  RIR_CHOICES,
  readGuideActivity,
  readScheduledWorkout,
  readSelectedWorkout,
  restSeconds,
  rirLabel,
  type SavedWorkout,
  type ScheduledWorkout,
  saveGuideSet,
  sessionLoadUnit,
  undoGuideSet,
  withRir,
} from "./workout-guide.ts";
import {
  clearPastGuideStates,
  type GuideState,
  guideNavigation,
  guideSearchKey,
  guideStateKey,
  readGuideState,
  sessionFromGuideSearch,
  writeGuideState,
} from "./workout-guide-state.ts";

type GuideEntryProps = {
  person: number;
  day: string | undefined;
  units: BodyUnits;
  online: boolean;
  refresh: () => Promise<unknown>;
};

export function RoutedWorkoutGuideEntry(props: GuideEntryProps) {
  const search = useRouterState({
    select: ({ location }): string | null => {
      const workout: unknown = location.search.workout;
      return typeof workout === "string" ? workout : null;
    },
  });
  const router = useRouter();
  const navigate = useNavigate({ from: "/" });
  const select = useCallback(
    (workout: string | null) => {
      const location = router.state.location;
      if (
        location.pathname !== "/" ||
        (workout === null && location.search.workout !== search)
      )
        return;
      void navigate(guideNavigation(location.search, workout));
    },
    [navigate, router, search],
  );
  const { day } = props;
  useEffect(() => {
    if (day && search !== null && sessionFromGuideSearch(search, day) === null)
      select(null);
  }, [day, search, select]);
  return <WorkoutGuideEntry {...props} search={search} select={select} />;
}

export function WorkoutGuideEntry({
  person,
  day,
  units,
  online,
  refresh,
  search,
  select,
}: GuideEntryProps & {
  search: string | null;
  select: (key: string | null) => void;
}) {
  const schedule = useQuery({
    ...liveRefresh,
    queryKey: [...scheduledWorkoutKey(person), day],
    queryFn: ({ signal }) => readScheduledWorkout(signal),
    enabled: online && day !== undefined,
  });
  const today = schedule.data;
  const scheduled =
    today && today.day === day && today.movements.length ? today : null;
  const session = day ? sessionFromGuideSearch(search, day) : null;
  const selected = useQuery({
    queryKey: ["selected-guide", person, day, session],
    queryFn: ({ signal }) => readSelectedWorkout(signal, session),
    enabled: online && session !== null,
    initialData:
      scheduled && guideSearchKey(scheduled) === search ? scheduled : undefined,
    staleTime: Infinity,
    gcTime: 0,
  });
  const chosen = selected.data;
  useEffect(() => {
    if (session !== null && chosen === null) select(null);
  }, [session, chosen, select]);
  const active =
    session !== null && chosen?.day === day && chosen?.movements.length
      ? chosen
      : null;
  useEffect(() => {
    if (day) clearPastGuideStates(person, day);
  }, [person, day]);
  if (!scheduled && !active)
    return schedule.isError || selected.isError ? (
      <output className="body-note">Couldn’t load workout</output>
    ) : null;
  return (
    <GuideTile
      scheduled={scheduled}
      active={active}
      online={online}
      pending={selected.isFetching}
      failed={selected.isError}
      open={(workout) => select(guideSearchKey(workout))}
      choose={(workout, key) => {
        const next = guideSearchKey({ ...workout, session: key });
        if (next === search && selected.isError) void selected.refetch();
        else select(next);
      }}
    >
      {active && (
        <GuideSession
          key={guideStateKey(person, active)}
          person={person}
          workout={active}
          units={units}
          online={online}
          refresh={refresh}
          close={() => select(null)}
        />
      )}
    </GuideTile>
  );
}

export function GuideTile({
  scheduled,
  active,
  online,
  pending,
  failed,
  open,
  choose,
  children,
}: {
  scheduled: ScheduledWorkout | null;
  active: ScheduledWorkout | null;
  online: boolean;
  pending: boolean;
  failed: boolean;
  open: (workout: ScheduledWorkout) => void;
  choose: (workout: ScheduledWorkout, key: string) => void;
  children?: ReactNode;
}) {
  const workout = scheduled ?? active;
  if (!workout) return null;
  const choices = scheduled ? guideChoices(scheduled) : [];
  return (
    <div className="guide-tile">
      <div>
        <strong>{workout.name}</strong>
        {workout.training_week && (
          <p className="body-note">{workout.training_week}</p>
        )}
      </div>
      {failed && <p role="alert">Couldn’t load workout</p>}
      <Dialog
        open={active !== null}
        onOpenChange={(isOpen) => {
          if (isOpen) open(workout);
        }}
      >
        {choices.length ? (
          choices.map((choice) => (
            <Button
              key={choice.key}
              disabled={choice.key !== workout.session && (pending || !online)}
              onClick={() => choose(workout, choice.key)}
            >
              {choice.where}
            </Button>
          ))
        ) : (
          <DialogTrigger asChild>
            <Button>Start</Button>
          </DialogTrigger>
        )}
        {children}
      </Dialog>
    </div>
  );
}

function GuideSession({
  person,
  workout,
  units,
  online,
  refresh,
  close,
}: {
  person: number;
  workout: ScheduledWorkout;
  units: BodyUnits;
  online: boolean;
  refresh: () => Promise<unknown>;
  close: () => void;
}) {
  const client = useQueryClient();
  const id = guideClientId(workout);
  const queryKey = ["guide-activity", person, id] as const;
  const activity = useQuery({
    queryKey,
    queryFn: ({ signal }) => readGuideActivity(workout, signal),
    enabled: online,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    refetchOnMount: "always",
  });
  const { refetch } = activity;
  const storageKey = guideStateKey(person, workout);
  const [guide, setGuide] = useState<GuideState | null>(() =>
    readGuideState(storageKey),
  );
  useLayoutEffect(() => {
    if (guide) writeGuideState(storageKey, guide);
  }, [storageKey, guide]);
  const finish = () => {
    writeGuideState(storageKey, null);
    publishRest(id, null);
    close();
  };
  const [confirm, setConfirm] = useState<SavedWorkout | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  type Action = { row: string; activity: SavedWorkout | null } & (
    | {
        kind: "done";
        change: ReturnType<typeof newGuideSet>;
        movement: PlannedMovement;
        startsRest: boolean;
      }
    | { kind: "undo"; id: string }
  );
  const [failedAction, setFailed] = useState<Action | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const settle = () => {
    client.setQueryData(queryKey, null);
    finish();
    void refresh();
  };
  const scope = { id: JSON.stringify(queryKey) };
  const save = useMutation({
    scope,
    networkMode: "always",
    mutationFn: async (action: Action) => {
      await client.cancelQueries({ queryKey });
      if (action.kind === "done")
        return saveGuideSet(workout, action.activity, action.change);
      if (!action.activity) throw new Error("Missing saved workout");
      return {
        activity: await undoGuideSet(workout, action.activity, action.id),
        saved: true,
      };
    },
    onSuccess: (result, action) => {
      client.setQueryData(queryKey, result.activity);
      setFailed(null);
      setMessage(result.saved ? null : "Not saved");
      const rest = guideRestAfterSave(result.saved, action, Date.now);
      setGuide((current) => ({ rest, cards: current?.cards ?? {} }));
      // A save that lands after the guide closed must not restart a cleared rest.
      if (rest === null || mounted.current) publishRest(id, rest);
    },
    onError: (error, action) => {
      if (closeStaleGuide(error, settle)) return;
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        setFailed(null);
        setMessage(
          error.code === "too_many_sets" ? "Set limit reached" : "Not saved",
        );
      } else setFailed(action);
      if (online) void refetch({ cancelRefetch: false });
    },
  });
  const discard = useMutation({
    scope,
    networkMode: "always",
    mutationFn: async (confirmed: SavedWorkout | null) => {
      await client.cancelQueries({ queryKey });
      if (confirmed) {
        await discardGuide(workout, confirmed);
        return null;
      }
      return readGuideActivity(workout);
    },
    onSuccess: (current) => {
      if (!current) settle();
      else {
        client.setQueryData(queryKey, current);
        setConfirm(current);
      }
    },
  });
  const [finished, setFinished] = useState(false);
  const propose = useMutation({
    scope,
    networkMode: "always",
    mutationFn: async (current: SavedWorkout) => ({
      current,
      proposal: await proposeGuide(current),
    }),
    onSuccess: ({ current, proposal }) => {
      if (proposal?.status !== "pending") {
        finish();
        void refresh();
        return;
      }
      client.setQueryData(queryKey, { ...current, proposal });
      setFinished(true);
    },
    onError: () => {
      finish();
      void refresh();
    },
  });
  const decide = useMutation({
    scope,
    networkMode: "always",
    mutationFn: (choice: { current: SavedWorkout; approve: boolean }) =>
      decideGuide(choice.current, choice.approve ? "approve" : "dismiss"),
    onSuccess: async (proposal, { current, approve }) => {
      client.setQueryData(queryKey, { ...current, proposal });
      if (!approve) return;
      await client.invalidateQueries({ queryKey: ["selected-guide", person] });
      await refresh();
    },
  });
  const busy =
    save.isPending ||
    discard.isPending ||
    propose.isPending ||
    decide.isPending;
  useEffect(() => {
    const update = () => {
      if (document.visibilityState === "visible" && !busy && online)
        void refetch();
    };
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [busy, online, refetch]);
  const saved = activity.data;
  const failed = pendingGuideAction(failedAction, saved);
  useEffect(() => {
    if (failedAction && !failed) setFailed(null);
  }, [failedAction, failed]);
  const blocked =
    busy ||
    !online ||
    activity.isFetching ||
    activity.isError ||
    saved === undefined;
  const fallbackUnit = sessionLoadUnit(workout, weightUnit(units));
  const occurrences = new Map<string, number>();
  const setsByExercise = new Map<string, SavedWorkout["sets"]>();
  for (const set of saved?.sets ?? []) {
    if (!set.client_set_id) continue;
    const group = setsByExercise.get(set.exercise) ?? [];
    group.push(set);
    setsByExercise.set(set.exercise, group);
  }
  const renderMovement = (movement: PlannedMovement, startsRest: boolean) => {
    const exercise = prescribedSet(movement).exercise;
    const offset = occurrences.get(exercise) ?? 0;
    occurrences.set(exercise, offset + movement.sets);
    const sets = setsByExercise.get(exercise) ?? [];
    const cardKey = JSON.stringify([exercise, offset]);
    const full = guide?.cards[cardKey] ?? !opensShort(movement);
    return (
      <Movement
        key={cardKey}
        full={full}
        toggle={() =>
          setGuide((current) => ({
            rest: current?.rest ?? null,
            cards: { ...current?.cards, [cardKey]: !full },
          }))
        }
        movement={movement}
        showRest={startsRest}
      >
        {Array.from({ length: movement.sets }, (_, setIndex) => {
          const row = JSON.stringify([exercise, offset + setIndex]);
          const position = offset + setIndex;
          const marked = sets[position];
          return (
            <GuideSet
              key={marked?.client_set_id ?? row}
              number={setIndex + 1}
              movement={movement}
              fallbackUnit={fallbackUnit}
              marked={marked}
              next={position === sets.length}
              previous={sets.at(-1)}
              busy={
                failed?.row === row
                  ? busy || !online || activity.isFetching
                  : blocked || failed !== null
              }
              failed={failed?.row === row}
              retry={() => {
                if (failed) save.mutate(failed);
              }}
              done={(input) =>
                save.mutate({
                  kind: "done",
                  row,
                  activity: saved ?? null,
                  change: newGuideSet(setInput(input)),
                  movement,
                  startsRest,
                })
              }
              undo={() => {
                if (saved && marked?.client_set_id)
                  save.mutate({
                    kind: "undo",
                    row,
                    activity: saved,
                    id: marked.client_set_id,
                  });
              }}
            />
          );
        })}
      </Movement>
    );
  };
  return (
    <DialogContent
      className="guide-screen"
      aria-describedby={undefined}
      showCloseButton={false}
    >
      <header className="body-head">
        <div>
          <DialogTitle>{workout.name}</DialogTitle>
          {workout.training_week && (
            <p className="body-note">{workout.training_week}</p>
          )}
        </div>
        {guide?.rest != null && <RestTimer key={guide.rest} end={guide.rest} />}
      </header>
      <div className="guide-movements">
        {saved?.proposal && (
          <ProposalView
            proposal={saved.proposal}
            busy={busy || !online}
            notice={
              decide.error instanceof ApiError &&
              decide.error.code === "proposal_stale"
                ? "Plan changed"
                : decide.isError
                  ? "Not saved"
                  : null
            }
            decide={(approve) => decide.mutate({ current: saved, approve })}
          />
        )}
        {online && activity.isError && (
          <Button variant="outline" onClick={() => void refetch()}>
            Retry loading workout
          </Button>
        )}
        {!online && <p className="body-note">Offline</p>}
        {message && <p role="alert">{message}</p>}
        {!finished &&
          movementBlocks(workout.movements).map((block) => {
            const movements = block.map(({ movement, startsRest }) =>
              renderMovement(movement, startsRest),
            );
            return movements.length > 1 ? (
              <section
                key={movements[0]?.key}
                className="guide-superset"
                aria-label={`Superset: ${block.map(({ movement }) => movement.name).join(" + ")}`}
              >
                {movements}
              </section>
            ) : (
              movements[0]
            );
          })}
      </div>
      <footer className="guide-actions">
        {discard.isError && <p role="alert">Couldn’t discard workout</p>}
        {finished ? (
          <Button
            disabled={busy}
            onClick={() => {
              finish();
              void refresh();
            }}
          >
            Close
          </Button>
        ) : confirm !== null ? (
          <>
            <p className="body-note">Delete saved workout?</p>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                discard.reset();
                setConfirm(null);
              }}
            >
              Cancel
            </Button>
            <Button
              disabled={blocked || !online || !saved}
              onClick={() => {
                discard.mutate(confirm);
              }}
            >
              Delete
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="outline"
              disabled={blocked}
              onClick={() => {
                if (saved || failed) discard.mutate(null);
                else finish();
              }}
            >
              Discard
            </Button>
            <Button
              disabled={busy || failed !== null}
              onClick={() => {
                publishRest(id, null);
                if (online && saved?.sets.length) propose.mutate(saved);
                else {
                  finish();
                  void refresh();
                }
              }}
            >
              Finish
            </Button>
          </>
        )}
      </footer>
    </DialogContent>
  );
}
export function ProposalView({
  proposal,
  busy,
  notice,
  decide,
}: {
  proposal: CoachProposal;
  busy: boolean;
  notice: string | null;
  decide: (approve: boolean) => void;
}) {
  return (
    <section className="guide-proposal" aria-label="Next session">
      <h3>Next session</h3>
      <ul>
        {proposal.lines.map((line) => (
          <li key={line.movement}>
            <strong>{line.movement}</strong> {proposalChange(line)}
            <span className="body-note">
              {line.reason}
              {line.rir !== null && ` · RIR ${line.rir}`}
            </span>
          </li>
        ))}
      </ul>
      {proposal.status === "pending" ? (
        <div className="guide-actions">
          {notice && <p role="alert">{notice}</p>}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => decide(false)}
          >
            Dismiss
          </Button>
          <Button disabled={busy} onClick={() => decide(true)}>
            Approve
          </Button>
        </div>
      ) : (
        <p className="body-note">
          {proposal.status === "approved" ? "Approved" : "Dismissed"}
        </p>
      )}
    </section>
  );
}

function RestTimer({ end }: { end: number }) {
  const [remaining, setRemaining] = useState(() => restSeconds(end, Date.now));
  const done = remaining === 0;
  const running = useRef(!done);
  useEffect(() => {
    if (done) return;
    const update = () => {
      const seconds = restSeconds(end, Date.now);
      setRemaining(seconds);
      if (seconds === 0 && running.current) {
        running.current = false;
        if (document.visibilityState === "visible") navigator.vibrate?.(200);
      }
    };
    const interval = window.setInterval(update, 200);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", update);
    };
  }, [end, done]);
  return (
    <span className="guide-rest" role="timer">
      {remaining === 0
        ? "Rest done"
        : `Rest ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`}
    </span>
  );
}

function Movement({
  movement,
  showRest,
  full,
  toggle,
  children,
}: {
  movement: PlannedMovement;
  showRest: boolean;
  full: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  const card = movement.card;
  const rest = card?.rest_seconds ?? DEFAULT_REST_SECONDS;
  const lastText = lastSetsText(movement);
  return (
    <section className="guide-movement">
      <h3>{movement.name}</h3>
      <p className="body-note">
        {movement.sets} × {movement.reps}
        {movement.load && ` · ${movement.load}`}
      </p>
      {lastText && <p className="body-note">{lastText}</p>}
      {card && (
        <>
          {(card.equipment || showRest) && (
            <p className="body-note">
              {card.equipment}
              {card.equipment && showRest && " · "}
              {showRest &&
                `Rest ${Math.floor(rest / 60)}:${String(rest % 60).padStart(2, "0")}`}
            </p>
          )}
          {full && (
            <>
              {(
                [
                  ["Setup", card.setup],
                  ["Cues", card.cues],
                  ["Common mistakes", card.mistakes],
                  ["Safety", card.safety],
                ] as const
              ).map(
                ([label, items]) =>
                  items.length > 0 && (
                    <div key={label}>
                      <h4>{label}</h4>
                      <ul>
                        {Array.from(new Set(items), (item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ),
              )}
              {Array.from(new Set(card.pictures), (url, index) => (
                <img
                  key={url}
                  src={url}
                  alt={`${movement.name} reference ${index + 1}`}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              ))}
            </>
          )}
          <Button variant="outline" aria-expanded={full} onClick={toggle}>
            {full ? "Show short card" : "Show full card"}
          </Button>
        </>
      )}
      {children}
    </section>
  );
}

function GuideSet({
  number,
  movement,
  fallbackUnit,
  marked,
  next,
  previous,
  busy,
  failed,
  retry,
  done,
  undo,
}: {
  number: number;
  movement: PlannedMovement;
  fallbackUnit: LoadUnit;
  marked: SavedWorkout["sets"][number] | undefined;
  next: boolean;
  previous: SavedWorkout["sets"][number] | undefined;
  busy: boolean;
  failed: boolean;
  retry: () => void;
  done: (row: ReturnType<typeof prescribedSet>) => void;
  undo: () => void;
}) {
  const [input, setInput] = useState<{ reps: string; load: string } | null>(
    null,
  );
  const [chosenRir, setChosenRir] = useState<number | null>(null);
  const base = prescribedSet(movement, fallbackUnit);
  const typed = marked
    ? setRow(marked)
    : { ...followSet(base, previous, number), ...input };
  const row = marked || chosenRir === null ? typed : withRir(typed, chosenRir);
  const locked = busy || !!marked || !next || failed;
  const inputId = useId();
  return (
    <form
      className="guide-set"
      aria-label={`${movement.name} set ${number}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (next && !busy && !marked && !failed) done(row);
      }}
    >
      <span>Set {number}</span>
      <label htmlFor={`${inputId}-reps`}>
        Reps
        <Input
          id={`${inputId}-reps`}
          type="number"
          inputMode="numeric"
          min="0"
          max="1000"
          value={row.reps}
          disabled={busy || !!marked || !next || failed}
          onChange={(event) =>
            setInput({ load: row.load, reps: event.target.value })
          }
        />
      </label>
      <label htmlFor={`${inputId}-load`}>
        Load ({row.load_unit})
        <Input
          id={`${inputId}-load`}
          type="number"
          inputMode="decimal"
          min="0"
          max="1000"
          step="any"
          value={row.load}
          disabled={busy || !!marked || !next || failed}
          onChange={(event) =>
            setInput({ reps: row.reps, load: event.target.value })
          }
        />
      </label>
      {failed ? (
        <Button type="button" disabled={busy} onClick={retry}>
          Retry
        </Button>
      ) : marked ? (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={(event) => {
            event.preventDefault();
            undo();
          }}
        >
          Undo
        </Button>
      ) : (
        <Button type="submit" disabled={busy || !next}>
          Done
        </Button>
      )}
      {row.kept.set_type !== "warmup" && (
        <fieldset
          className="guide-rir"
          aria-label="Reps in reserve"
          disabled={locked}
        >
          <span>RIR</span>
          {RIR_CHOICES.map((choice) => (
            <Button
              key={choice}
              type="button"
              variant={row.kept.rir_low === choice ? "default" : "outline"}
              aria-pressed={row.kept.rir_low === choice}
              onClick={() => setChosenRir(choice)}
            >
              {rirLabel(choice)}
            </Button>
          ))}
        </fieldset>
      )}
      {failed && <p role="alert">Not saved</p>}
    </form>
  );
}
