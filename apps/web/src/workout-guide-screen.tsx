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
  decideGuide,
  discardGuide,
  FINISH_PAGE,
  followSet,
  type GuidePage,
  guideChoices,
  guideClientId,
  guidePages,
  guideRestAfterSave,
  lastSetsText,
  newGuideSet,
  openingPage,
  opensShort,
  type PlannedMovement,
  pageTitle,
  pendingGuideAction,
  prescribedSet,
  proposalCards,
  proposeGuide,
  RIR_CHOICES,
  readGuideActivity,
  readScheduledWorkout,
  readSelectedWorkout,
  restLength,
  restText,
  rirLabel,
  type SavedWorkout,
  type ScheduledWorkout,
  saveGuideSet,
  sessionLoadUnit,
  standingFailures,
  undoGuideSet,
  versionLabel,
  withRir,
} from "./workout-guide.ts";
import {
  GuideFailures,
  GuideHeader,
  GuideList,
  GuideNav,
  GuidePager,
  turnTo,
} from "./workout-guide-pages.tsx";
import {
  clearPastGuideStates,
  type GuideState,
  guideNavigation,
  guideSearchKey,
  guideStateKey,
  mergeGuideState,
  readGuideState,
  sessionFromGuideSearch,
  writeGuideState,
} from "./workout-guide-state.ts";
import "./workout-guide.css";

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
  const picture = firstPicture(workout.movements);
  return (
    <div className="guide-tile guide-scope">
      <div className="guide-hero guide-poster">
        {picture && <img src={picture} alt="" referrerPolicy="no-referrer" />}
        <div className="guide-over">
          {workout.training_week && <p>{workout.training_week}</p>}
          <h2>{workout.name}</h2>
        </div>
      </div>
      {failed && <p role="alert">Couldn’t load workout</p>}
      <Dialog
        open={active !== null}
        onOpenChange={(isOpen) => {
          if (isOpen) open(workout);
        }}
      >
        <div className="guide-starts">
          {choices.length ? (
            choices.map((choice) => (
              <Button
                key={choice.key}
                className={
                  choice.key === scheduled?.session
                    ? "guide-start guide-filled"
                    : "guide-start guide-outlined"
                }
                variant={
                  choice.key === scheduled?.session ? "default" : "outline"
                }
                disabled={
                  choice.key !== workout.session && (pending || !online)
                }
                onClick={() => choose(workout, choice.key)}
              >
                <StartRow label={choice.label} details={choice.details} />
              </Button>
            ))
          ) : (
            <DialogTrigger asChild>
              <Button className="guide-start guide-filled">
                <StartRow
                  {...versionLabel(
                    workout.session ?? "",
                    workout.where ?? workout.name,
                  )}
                />
              </Button>
            </DialogTrigger>
          )}
        </div>
        {children}
      </Dialog>
    </div>
  );
}

const firstPicture = (movements: PlannedMovement[]) =>
  movements.find((movement) => movement.card?.pictures.length)?.card
    ?.pictures[0];

function StartRow({ label, details }: { label: string; details: string[] }) {
  return (
    <>
      <span>
        {label}
        {details.map((detail) => (
          <small key={detail}> {detail}</small>
        ))}
      </span>{" "}
      <em>
        Start{" "}
        <span className="guide-arrow" aria-hidden="true">
          ›
        </span>
      </em>
    </>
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
    close();
  };
  const [confirm, setConfirm] = useState<SavedWorkout | null>(null);
  type Action = {
    row: string;
    page: string;
    activity: SavedWorkout | null;
  } & (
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
      const restTotal =
        rest !== null && action.kind === "done"
          ? restLength(action.movement)
          : undefined;
      setGuide((current) => mergeGuideState(current, { rest, restTotal }));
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
      } else {
        setMessage(null);
        setFailed(action);
      }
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
      // A new proposal does not inherit the last one's failure.
      decide.reset();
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
  const setsByExercise = new Map<string, SavedWorkout["sets"]>();
  for (const set of saved?.sets ?? []) {
    if (!set.client_set_id) continue;
    const group = setsByExercise.get(set.exercise) ?? [];
    group.push(set);
    setsByExercise.set(set.exercise, group);
  }
  const pages = guidePages(workout.movements, saved?.sets ?? []);
  // null until a saved page, the person or the first activity read picks one.
  const [page, setPage] = useState<string | null>(() =>
    pages.some(({ key }) => key === guide?.page) ? (guide?.page ?? null) : null,
  );
  const index = Math.max(
    0,
    pages.findIndex(({ key }) => key === page),
  );
  const current = pages[index]?.key ?? FINISH_PAGE;
  const pager = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const target = useRef<{ page: string; row?: string } | null>(null);
  const choose = useRef(() => {});
  choose.current = () => {
    if (page !== null || moved.current || saved === undefined) return;
    moved.current = true;
    const key = openingPage(pages, saved?.proposal?.status === "pending");
    setPage(key);
    setGuide((state) => mergeGuideState(state, { page: key }));
    turnTo(
      pager.current,
      pages.findIndex((candidate) => candidate.key === key),
      "auto",
    );
  };
  const read = saved !== undefined;
  useEffect(() => {
    if (read) choose.current();
  }, [read]);
  const land = useCallback((to: { page: string; row?: string }) => {
    const node = Array.from(pager.current?.children ?? []).find(
      (child) => child.getAttribute("data-page") === to.page,
    );
    if (!(node instanceof HTMLElement)) return;
    const row = Array.from(node.querySelectorAll<HTMLElement>("[data-row]"));
    const set = row.find((element) => element.dataset.row === to.row);
    set?.scrollIntoView({ block: "nearest" });
    (set ?? node).focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const to = target.current;
    target.current = null;
    if (to?.page === current) land(to);
  }, [current, land]);
  const turn = (to: number) => {
    moved.current = true;
    turnTo(
      pager.current,
      to,
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    );
  };
  const jump = (to: number, row?: string) => {
    const key = pages[to]?.key;
    if (key === undefined) return;
    if (key === current) return land({ page: key, row });
    target.current = { page: key, row };
    turn(to);
  };
  const settleOn = (to: number) => {
    const key = pages[to]?.key;
    if (key === undefined) return;
    setPage(key);
    setGuide((state) => mergeGuideState(state, { page: key }));
  };
  const after = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (finished) after.current?.focus();
  }, [finished]);
  const renderMovement = (
    pageKey: string,
    {
      movement,
      startsRest,
      exercise,
      offset,
      cardKey,
    }: GuidePage["movements"][number],
  ) => {
    const sets = setsByExercise.get(exercise) ?? [];
    const full = guide?.cards[cardKey] ?? !opensShort(movement);
    return (
      <Movement
        key={cardKey}
        full={full}
        toggle={() =>
          setGuide((state) =>
            mergeGuideState(state, { cards: { [cardKey]: !full } }),
          )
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
              row={row}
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
                  page: pageKey,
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
                    page: pageKey,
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
  const proposal = saved?.proposal && (
    <ProposalView
      proposal={saved.proposal}
      movements={workout.movements}
      busy={busy || !online}
      decide={(approve) => decide.mutate({ current: saved, approve })}
    />
  );
  const ends = (
    <div className="guide-actions guide-ending">
      {confirm !== null ? (
        <>
          <p className="body-note">Delete saved workout?</p>
          <Button
            className="guide-outlined"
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
            disabled={busy || failed !== null}
            onClick={() => {
              if (online && saved?.sets.length) propose.mutate(saved);
              else {
                finish();
                void refresh();
              }
            }}
          >
            Finish
          </Button>
          <Button
            className="guide-outlined"
            variant="outline"
            disabled={blocked}
            onClick={() => {
              if (saved || failed) discard.mutate(null);
              else finish();
            }}
          >
            Discard
          </Button>
        </>
      )}
    </div>
  );
  return (
    <DialogContent
      className="guide-screen guide-scope"
      aria-describedby={undefined}
      showCloseButton={false}
      // Not the title, which would be ringed after a reload; just past it, so Shift+Tab finds it.
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        (event.currentTarget as HTMLElement)
          .querySelector<HTMLElement>(".guide-status")
          ?.focus();
      }}
    >
      <GuideHeader
        title={
          // Focusable so the dialog's focus trap has a first control that is never inert.
          <DialogTitle className="guide-session" tabIndex={0}>
            {workout.name}
          </DialogTitle>
        }
        name={workout.name}
        week={workout.training_week}
        pages={pages}
        current={current}
        rest={guide?.rest ?? null}
        restTotal={guide?.restTotal}
      >
        {!online && <p>Offline</p>}
        {online && activity.isError && (
          <Button variant="outline" onClick={() => void refetch()}>
            Retry loading workout
          </Button>
        )}
        {message && <p role="alert">{message}</p>}
        <GuideFailures {...standingFailures(saved, discard, decide.error)} />
        {failed && (
          <Button
            variant="outline"
            disabled={finished}
            onClick={() =>
              jump(
                pages.findIndex(({ key }) => key === failed.page),
                failed.row,
              )
            }
          >
            <span role="alert">Not saved</span>
          </Button>
        )}
      </GuideHeader>
      {finished ? (
        <div className="guide-after" ref={after} tabIndex={-1}>
          {proposal}
        </div>
      ) : (
        <GuidePager
          pager={pager}
          opening={index}
          scrolled={() => {
            moved.current = true;
          }}
          settle={settleOn}
        >
          {pages.map((shown) => {
            const movements = shown.movements.map((placed) =>
              renderMovement(shown.key, placed),
            );
            return (
              <section
                key={shown.key}
                className="guide-page"
                data-page={shown.key}
                aria-label={pageTitle(shown)}
                tabIndex={-1}
                inert={shown.key !== current}
              >
                {shown.key === FINISH_PAGE ? (
                  <>
                    {proposal}
                    {ends}
                  </>
                ) : movements.length > 1 ? (
                  <section
                    className="guide-superset"
                    aria-label={`Superset: ${pageTitle(shown)}`}
                  >
                    {movements}
                  </section>
                ) : (
                  movements
                )}
              </section>
            );
          })}
        </GuidePager>
      )}
      {finished ? (
        <footer className="guide-actions guide-close">
          <Button
            className="guide-outlined"
            variant="outline"
            disabled={busy}
            onClick={() => {
              finish();
              void refresh();
            }}
          >
            Close
          </Button>
        </footer>
      ) : (
        <GuideNav
          pages={pages}
          index={index}
          // Reaching an end disables the pressed arrow, so focus goes to the page.
          turn={(to) =>
            to === 0 || to === pages.length - 1 ? jump(to) : turn(to)
          }
        >
          <GuideList
            pages={pages}
            index={index}
            failed={failed?.page ?? null}
            choose={jump}
          />
        </GuideNav>
      )}
    </DialogContent>
  );
}
export function ProposalView({
  proposal,
  movements = [],
  busy,
  decide,
}: {
  proposal: CoachProposal;
  movements?: PlannedMovement[];
  busy: boolean;
  decide: (approve: boolean) => void;
}) {
  return (
    <section className="guide-proposal" aria-label="Next session">
      <h3>Next session</h3>
      <ul>
        {proposalCards(proposal.lines, movements).map((line) => {
          const picture = firstPicture(
            movements.filter(
              (movement) => movement.name.trim() === line.movement,
            ),
          );
          return (
            <li key={line.movement} className="guide-hero">
              {picture && (
                <img src={picture} alt="" referrerPolicy="no-referrer" />
              )}
              <span className="guide-tag" data-action={line.action}>
                {line.tag}
              </span>
              <div className="guide-over">
                <h4>{line.movement}</h4>
                <p className="guide-change">
                  {line.was && (
                    <>
                      <span className="guide-was">
                        <LoadFigure load={line.was} />
                      </span>{" "}
                      <span className="guide-to">→</span>{" "}
                    </>
                  )}
                  <LoadFigure load={line.load} />
                </p>
                <p>
                  {line.reason}
                  {line.rir !== null && ` · RIR ${line.rir}`}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="guide-answer">
        {proposal.status === "pending" ? (
          <>
            <Button
              className="guide-outlined"
              variant="outline"
              disabled={busy}
              onClick={() => decide(false)}
            >
              Dismiss
            </Button>
            <Button disabled={busy} onClick={() => decide(true)}>
              Approve
            </Button>
          </>
        ) : (
          <p>{proposal.status === "approved" ? "Approved" : "Dismissed"}</p>
        )}
      </div>
    </section>
  );
}

/** Numbers large and their units small; a load with no number stays in words. */
function LoadFigure({ load }: { load: string }) {
  const parts = load.split(/(\d+(?:\.\d+)?)/);
  if (parts.length === 1) return <span className="guide-word">{load}</span>;
  return (
    <span className="guide-figure">
      {parts.map((part, index) =>
        // The parts of one load never reorder.
        // biome-ignore lint/suspicious/noArrayIndexKey: position is identity
        index % 2 ? <b key={index}>{part}</b> : part,
      )}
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
  const rest = restLength(movement);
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
              {showRest && `Rest ${restText(rest)}`}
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
  row: rowKey,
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
  row: string;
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
      data-row={rowKey}
      tabIndex={-1}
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
    </form>
  );
}
