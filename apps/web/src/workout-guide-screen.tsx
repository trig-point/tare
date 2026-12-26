import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiError, liveRefresh } from "./api.ts";
import { type BodyUnits, weightUnit } from "./body-units.ts";
import { Sheet } from "./health.tsx";
import { setInput } from "./health-api.ts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "./shared/ui/index.ts";
import { scheduledWorkoutKey } from "./today-api.ts";
import {
  type CoachProposal,
  closeStaleGuide,
  decideGuide,
  discardGuide,
  FINISH_PAGE,
  type GuidePage,
  guideChoices,
  guideClientId,
  guidePages,
  guideRestAfterSave,
  newGuideSet,
  openingPage,
  type PlannedMovement,
  pageTitle,
  pendingGuideAction,
  proposalCards,
  proposeGuide,
  publishRest,
  readGuideActivity,
  readScheduledWorkout,
  readSelectedWorkout,
  type SavedWorkout,
  type ScheduledWorkout,
  type SetValues,
  sameMovement,
  saveGuideSet,
  sessionLoadUnit,
  standingFailures,
  undoGuideSet,
  updateGuideSet,
  versionLabel,
} from "./workout-guide.ts";
import { GuideCard, Load, Pictures } from "./workout-guide-card.tsx";
import { useSetChanges } from "./workout-guide-changes.ts";
import {
  GuideFailures,
  GuideHeader,
  GuideList,
  GuideListRows,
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
  const scheduled = today && today.day === day ? today : null;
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
  const [listing, setListing] = useState(false);
  const workout = scheduled ?? active;
  if (!workout) return null;
  const upNext =
    workout.kind !== "lift" &&
    workout.sessions.find(({ key }) => key === workout.up_next);
  const choices = scheduled ? guideChoices(scheduled) : [];
  const picture = firstPicture(workout.movements);
  return (
    <div className="guide-tile guide-scope">
      <div className="guide-hero guide-poster">
        {picture && <Pictures movement={picture} still />}
        <div className="guide-caption">
          {workout.training_week && <p>{workout.training_week}</p>}
          <h2>{workout.name}</h2>
          {upNext && <p>Up next: {upNext.name}</p>}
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
          ) : workout.movements.length ? (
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
          ) : null}
          <Button variant="ghost" onClick={() => setListing(true)}>
            Change workout
          </Button>
        </div>
        {children}
      </Dialog>
      <Sheet open={listing} onOpenChange={setListing} title="Change workout">
        <SessionList
          workout={workout}
          locked={pending || !online}
          pick={(key) => {
            setListing(false);
            choose(workout, key);
          }}
        />
      </Sheet>
    </div>
  );
}

function SessionList({
  workout,
  locked,
  pick,
}: {
  workout: ScheduledWorkout;
  locked: boolean;
  pick: (key: string) => void;
}) {
  const { last_logged: last, sessions } = workout;
  const lastName = sessions.find(({ key }) => key === last?.session)?.name;
  return (
    <div className="grid gap-2">
      {last && (
        <p className="body-note">
          Last: {lastName},{" "}
          {new Date(`${last.day}T00:00:00Z`).toLocaleDateString([], {
            month: "short",
            day: "numeric",
            timeZone: "UTC",
          })}
        </p>
      )}
      {sessions.map(({ key, name, where, movement_count }) => {
        const version = versionLabel(key, where);
        return (
          <Button
            key={key}
            variant="outline"
            className="h-auto min-h-11 justify-between text-left whitespace-normal"
            disabled={!movement_count || (key !== workout.session && locked)}
            onClick={() => pick(key)}
          >
            <span>
              {name}
              <small className="block text-ink-2">
                {[version.label, ...version.details].join(" · ")}
              </small>
            </span>
            {key === workout.up_next && <em>Up next</em>}
          </Button>
        );
      })}
    </div>
  );
}

const firstPicture = (movements: PlannedMovement[]) =>
  movements.find((movement) => movement.card?.pictures.length);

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
    publishRest({ person, workout: id, end: null });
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
  type Action = {
    row: string;
    page: string;
    activity: SavedWorkout | null;
  } & (
    | {
        kind: "done";
        change: ReturnType<typeof newGuideSet>;
        /** Seconds of rest this save starts. */
        rest: number | null;
      }
    | { kind: "undo"; id: string }
    | { kind: "change"; id: string; values: SetValues }
  );
  const [failedAction, setFailed] = useState<Action | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const changes = useSetChanges();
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
      if (action.kind === "change")
        return updateGuideSet(
          workout,
          action.activity,
          action.id,
          action.values,
        );
      return {
        activity: await undoGuideSet(workout, action.activity, action.id),
        saved: true,
      };
    },
    onSuccess: (result, action) => {
      client.setQueryData(queryKey, result.activity);
      // The tile behind must reopen this session even if the guide is left with Back.
      void client.invalidateQueries({ queryKey: scheduledWorkoutKey(person) });
      setFailed(null);
      setMessage(result.saved ? null : "Not saved");
      if (action.kind === "change") changes.close(action.page, action.id);
      const rest = guideRestAfterSave(result.saved, action, Date.now);
      if (rest === undefined) return;
      const started =
        rest !== null && action.kind === "done"
          ? { restTotal: action.rest ?? undefined, restRow: action.row }
          : { restTotal: undefined, restRow: undefined };
      setGuide((current) => mergeGuideState(current, { rest, ...started }));
      // A save that lands after the guide closed must not restart a cleared rest.
      if (rest === null || mounted.current)
        publishRest({
          person,
          workout: id,
          end: rest,
          searchKey: guideSearchKey(workout),
        });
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
  const { close: closeChange } = changes;
  useEffect(() => {
    if (!failedAction || failed) return;
    setFailed(null);
    if (failedAction.kind === "change")
      closeChange(failedAction.page, failedAction.id);
  }, [failedAction, failed, closeChange]);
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
  const renderExercise = (shown: GuidePage, position: number) => (
    <GuideCard
      session={workout.movements}
      page={shown}
      next={pages[position + 1]}
      sets={setsByExercise}
      fallbackUnit={fallbackUnit}
      failed={failed?.page === shown.key ? failed : null}
      locked={blocked || failed !== null}
      changes={changes.on(
        shown.key,
        // A failed change holds its row open until it is retried or cancelled.
        failed?.kind === "change" && failed.page === shown.key
          ? failed.id
          : null,
      )}
      saving={save.isPending}
      save={(row, id, values) => {
        if (saved)
          save.mutate({
            kind: "change",
            row,
            page: shown.key,
            activity: saved,
            id,
            values,
          });
      }}
      cancel={(id) => {
        if (failed?.kind === "change" && failed.id === id) setFailed(null);
        setMessage(null);
        changes.close(shown.key, id);
      }}
      retryLocked={busy || !online || activity.isFetching}
      rest={
        guide?.rest != null && guide.restTotal !== undefined
          ? { end: guide.rest, total: guide.restTotal, row: guide.restRow }
          : null
      }
      done={(row, input, rest) =>
        save.mutate({
          kind: "done",
          row,
          page: shown.key,
          activity: saved ?? null,
          change: newGuideSet(setInput(input)),
          rest,
        })
      }
      undo={(row, id) => {
        if (saved)
          save.mutate({
            kind: "undo",
            row,
            page: shown.key,
            activity: saved,
            id,
          });
      }}
      retry={() => {
        if (failed) save.mutate(failed);
      }}
      forward={() => jump(position + 1)}
    />
  );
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
              publishRest({ person, workout: id, end: null });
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
      {/* The side list of a wide screen; hidden, and so unfocusable, below it. */}
      {!finished && (
        <nav className="guide-rail" aria-label="Exercises">
          <GuideListRows
            pages={pages}
            index={index}
            failed={failed?.page ?? null}
            choose={jump}
          />
        </nav>
      )}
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
          {pages.map((shown, position) => (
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
              ) : (
                renderExercise(shown, position)
              )}
            </section>
          ))}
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
            movements.filter((movement) =>
              sameMovement(movement.name, line.movement),
            ),
          );
          return (
            <li key={line.movement} className="guide-hero">
              {picture && <Pictures movement={picture} still />}
              <span className="guide-tag" data-action={line.action}>
                {line.tag}
              </span>
              <div className="guide-caption">
                <h4>{line.movement}</h4>
                <p className="guide-change">
                  {line.was && (
                    <>
                      <span className="guide-was">
                        <Load text={line.was} />
                      </span>{" "}
                      <span className="guide-to">→</span>{" "}
                    </>
                  )}
                  <Load text={line.load} />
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
