import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
} from "@tanstack/react-query";
import {
  Link,
  Outlet,
  RouterProvider,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import {
  BookOpen,
  CalendarDays,
  ChevronLeft,
  CloudCheck,
  MessageCircle,
  Settings,
  Utensils,
} from "lucide-react";
import {
  createContext,
  type FormEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { AddFood } from "./add-food.tsx";
import { ApiError, type Session } from "./api.ts";
import { BodyFatCard } from "./body-fat.tsx";
import type { BodyUnits } from "./body-units.ts";
import { BottomNav, createAppRouter } from "./nav.tsx";
import { RejectedEntries } from "./outbox-editor.tsx";
import { browserOnline } from "./outbox-http.ts";
import { OutboxReplay, type QueueSnapshot } from "./outbox-replay.ts";
import { OutboxSession } from "./outbox-session.ts";
import { openOutboxStore, type QueueEntry } from "./outbox-store.ts";
import { outboxView } from "./outbox-view.ts";
import { PantrySection } from "./pantry.tsx";
import {
  BodyUnitsSetting,
  ProfileSection,
  WeightForm,
  WorkoutColorSetting,
} from "./profile.tsx";
import {
  applyWorkoutColor,
  bodyUnitsKey,
  cacheBodyUnits,
  cachedBodyUnits,
  cachedWorkoutColor,
  cacheWorkoutColor,
  readBodyUnits,
  readWorkoutColor,
  workoutColorKey,
} from "./profile-api.ts";
import { Questions } from "./questions.tsx";
import { questionsKey, readQuestions } from "./questions-api.ts";
import { RecipesPage } from "./recipes.tsx";
import { Restaurants } from "./restaurants.tsx";
import { AccountRow, AccountSettings } from "./settings.tsx";
import {
  Button,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "./shared/ui/index.ts";
import { StoredChat } from "./stored-chat.tsx";
import { Today, useSettledRefresh } from "./today.tsx";
import { UpdateNotice } from "./update-notice.tsx";
import { Week } from "./week.tsx";
import { WeightChart } from "./weight-chart.tsx";
import "./style.css";

const client = new QueryClient();
async function openRuntime() {
  const store = await openOutboxStore();
  const sessions = new OutboxSession(store, client);
  const queue = new OutboxReplay({
    store,
    onSession: async (outcome, version) => {
      await sessions.accept(outcome, version);
    },
    onIdentityRefused: () => sessions.identityRefused(),
  });
  sessions.wake = () => {
    void queue.wake();
  };
  return { store, sessions, queue };
}
type Runtime = Awaited<ReturnType<typeof openRuntime>>;
type App = {
  runtime: Runtime;
  session: Session;
  records: QueueEntry[];
  online: boolean;
  units: BodyUnits;
  workoutColor: string | null;
};
const appContext = createContext<App | null>(null);
function useApp() {
  const app = useContext(appContext);
  if (!app) throw new Error("Session missing");
  return app;
}
function App() {
  const [attempt, setAttempt] = useState(0);
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  return (
    <main>
      <header className="topbar">
        <span className="brand">
          <span className="mark" aria-hidden="true">
            t
          </span>
          Tare
        </span>
        <span className="topbar-actions">
          <span ref={setStatusSlot} className="contents" />
          <Tooltip>
            <TooltipTrigger asChild>
              {/* aria-disabled rather than disabled keeps the button focusable, so its tooltip is reachable. */}
              <Button
                variant="ghost"
                size="icon"
                aria-disabled="true"
                aria-label="Chat"
                className="chat-entry"
              >
                <MessageCircle />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Chat is coming</TooltipContent>
          </Tooltip>
        </span>
      </header>
      <UpdateNotice />
      <RuntimeShell
        key={attempt}
        retry={() => setAttempt(attempt + 1)}
        statusSlot={statusSlot}
      />
    </main>
  );
}
function RuntimeShell({
  retry,
  statusSlot,
}: {
  retry: () => void;
  statusSlot: HTMLElement | null;
}) {
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let opened: Runtime | null = null;
    setRuntime(null);
    setFailed(false);
    void openRuntime()
      .then(async (value) => {
        opened = value;
        if (active) {
          setRuntime(value);
          await value.queue.start();
        } else {
          await value.queue.close();
          value.store.close();
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      if (opened) {
        const value = opened;
        void value.queue
          .close()
          .catch(() => console.error("Outbox close failed"))
          .finally(() => value.store.close());
      }
    };
  }, []);
  return (
    <>
      {failed ? (
        <section>
          <p role="alert">Storage unavailable</p>
          <button type="button" onClick={retry}>
            Try again
          </button>
        </section>
      ) : runtime ? (
        <SessionHome runtime={runtime} statusSlot={statusSlot} />
      ) : (
        <output>Loading...</output>
      )}
    </>
  );
}
function SessionHome({
  runtime,
  statusSlot,
}: {
  runtime: Runtime;
  statusSlot: HTMLElement | null;
}) {
  const session = useQuery(runtime.sessions.query());
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  const [online, setOnline] = useState(browserOnline);
  useEffect(() => {
    const unsubscribe = runtime.queue.subscribe(setQueue);
    const connection = () => setOnline(browserOnline());
    window.addEventListener("online", connection);
    window.addEventListener("offline", connection);
    return () => {
      unsubscribe();
      window.removeEventListener("online", connection);
      window.removeEventListener("offline", connection);
    };
  }, [runtime]);
  const view = outboxView(session.data, queue, online, session.isError);
  const person = view.session?.user.id;
  const preference = useQuery({
    queryKey: bodyUnitsKey(person ?? 0),
    queryFn: ({ signal }) => readBodyUnits(signal),
    enabled: online && person !== undefined,
  });
  const savedUnits = preference.data;
  const units =
    savedUnits ?? (person === undefined ? "metric" : cachedBodyUnits(person));
  useEffect(() => {
    if (person !== undefined && savedUnits !== undefined)
      cacheBodyUnits(person, savedUnits);
  }, [person, savedUnits]);
  const savedColor = useQuery({
    queryKey: workoutColorKey(person ?? 0),
    queryFn: ({ signal }) => readWorkoutColor(person ?? 0, signal),
    enabled: online && person !== undefined,
  }).data;
  // Null is a saved choice (orange), so only an unread value falls back to this device's copy.
  const workoutColor =
    savedColor !== undefined
      ? savedColor
      : person === undefined
        ? null
        : cachedWorkoutColor(person);
  useEffect(() => {
    if (person !== undefined && savedColor !== undefined)
      cacheWorkoutColor(person, savedColor);
  }, [person, savedColor]);
  // Before paint, so a workout restored on reload never flashes orange.
  useLayoutEffect(() => {
    const root = document.documentElement;
    applyWorkoutColor(root, workoutColor);
    return () => applyWorkoutColor(root, null);
  }, [workoutColor]);
  const status = (
    <output className="queue-status">
      {view.status === "Synced" ? (
        <span className="flex text-ink-3">
          <CloudCheck aria-hidden="true" size={20} />
          <span className="sr-only">Synced</span>
        </span>
      ) : (
        view.status
      )}
      {view.pending > 0 && view.status !== `${view.pending} pending` && (
        <span>{view.pending} pending</span>
      )}
      {view.rejected > 0 && view.status !== `${view.rejected} rejected` && (
        <span>{view.rejected} rejected</span>
      )}
      {view.signIn && !view.signInPrompt && <a href="/api/sign-in">Sign in</a>}
    </output>
  );
  return (
    <section className="app-shell">
      {statusSlot ? createPortal(status, statusSlot) : status}
      {view.signInPrompt && (
        <div
          role="alert"
          className="mx-4 my-3 flex items-center justify-between gap-3 rounded-md border border-needs-human p-3"
        >
          <span className="font-medium">Sign in needed</span>
          <Button asChild>
            <a href="/api/sign-in">Sign in</a>
          </Button>
        </div>
      )}
      {view.storageWarning && <p>Storage may be cleared</p>}
      {view.foodNameTaken && (
        <output className="block px-4 text-sm text-ink-2">
          Not saved: a food with this name exists
        </output>
      )}
      {view.screen === "loading" && <output>Loading...</output>}
      {view.screen === "offline" && <p>You’re offline.</p>}
      {view.screen === "outage" && (
        <>
          <p>Couldn’t connect</p>
          <button type="button" onClick={() => void session.refetch()}>
            Try again
          </button>
        </>
      )}
      {view.screen === "signed_out" && <SignIn sessions={runtime.sessions} />}
      {view.screen === "app" && view.session && (
        <appContext.Provider
          value={{
            runtime,
            session: view.session,
            records: view.records,
            online,
            units,
            workoutColor,
          }}
        >
          <TabShell />
        </appContext.Provider>
      )}
      <RejectedEntries
        entries={view.records}
        replay={runtime.queue}
        units={units}
      />
    </section>
  );
}

function TabShell() {
  const { runtime, session, records, online } = useApp();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  useSettledRefresh(session.user.id, runtime.queue, records);
  const questions = useQuery({
    queryKey: questionsKey(session.user.id),
    queryFn: ({ signal }) => readQuestions(signal),
    enabled: online,
  });
  return (
    <>
      <div className="screen" key={`${session.user.id}${pathname}`}>
        <Outlet />
      </div>
      <BottomNav questions={questions.data?.length} />
    </>
  );
}

function TodayScreen() {
  const { runtime, session, records, online, units } = useApp();
  return (
    <Today
      replay={runtime.queue}
      person={session.user}
      records={records}
      online={online}
      units={units}
    />
  );
}
function QuestionsScreen() {
  const { session, online } = useApp();
  return <Questions person={session.user.id} online={online} />;
}
function AddFoodScreen() {
  const { runtime, session, online } = useApp();
  return (
    <AddFood person={session.user} replay={runtime.queue} online={online} />
  );
}
function PantryScreen() {
  const { session, online } = useApp();
  return <PantrySection person={session.user.id} online={online} />;
}
function ChatScreen() {
  const { runtime, session, online, records } = useApp();
  return (
    <StoredChat
      person={session.user}
      replay={runtime.queue}
      online={online}
      records={records}
    />
  );
}
function RestaurantsScreen() {
  const { session, online } = useApp();
  return <Restaurants person={session.user.id} online={online} />;
}
function WeekScreen() {
  const { session, online } = useApp();
  return <Week person={session.user.id} online={online} />;
}
function RecipesScreen() {
  const { session, online } = useApp();
  return <RecipesPage person={session.user.id} online={online} />;
}
function YouScreen() {
  const { runtime, session, online, units } = useApp();
  return (
    <section aria-label="You" className="you-screen p-0">
      <div className="page-head">
        <h1>You</h1>
        <div className="you-links">
          <Link to="/restaurants" className="button">
            <Utensils aria-hidden="true" size={16} />
            Restaurants
          </Link>
          <Link to="/recipes" className="button">
            <BookOpen aria-hidden="true" size={16} />
            Recipes
          </Link>
          <Link to="/week" className="button">
            <CalendarDays aria-hidden="true" size={16} />
            Week
          </Link>
          <Link to="/settings" className="button">
            <Settings aria-hidden="true" size={16} />
            Settings
          </Link>
        </div>
      </div>
      <div className="you-grid">
        <div className="you-weight">
          <WeightChart
            person={session.user.id}
            online={online}
            units={units}
            entry={
              <WeightForm
                person={session.user}
                replay={runtime.queue}
                units={units}
              />
            }
          />
        </div>
        <div className="you-body-fat">
          <BodyFatCard person={session.user.id} online={online} />
        </div>
      </div>
    </section>
  );
}
function SettingsScreen() {
  const { runtime, session, online, units, workoutColor } = useApp();
  const navigate = useNavigate();
  const signOut = useMutation({
    mutationFn: () => runtime.sessions.signOut(session),
    // Access sign-out leaves the page for the logout URL; a router replace could cancel that.
    onSuccess: () => {
      if (session.mode === "fallback")
        void navigate({ to: "/", replace: true });
    },
  });
  return (
    <>
      <Link to="/you" className="back-link" aria-label="Back to You">
        <ChevronLeft aria-hidden="true" size={18} />
        You
      </Link>
      <AccountSettings
        session={session}
        online={online}
        body={
          <>
            <BodyUnitsSetting
              person={session.user.id}
              online={online}
              units={units}
            />
            <WorkoutColorSetting
              person={session.user.id}
              online={online}
              color={workoutColor}
            />
            <ProfileSection
              person={session.user.id}
              online={online}
              units={units}
            />
          </>
        }
        signOut={
          <div>
            <AccountRow
              session={session}
              pending={signOut.isPending}
              onSignOut={() => signOut.mutate()}
            />
            {signOut.isError && (
              <p role="alert">Couldn’t sign out. Try again.</p>
            )}
          </div>
        }
      />
    </>
  );
}

function SignIn({ sessions }: { sessions: OutboxSession }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const signIn = useMutation({
    mutationFn: () => sessions.signIn(username, password),
    onSuccess: () => setPassword(""),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    signIn.mutate();
  }
  return (
    <section>
      <h1>Sign in</h1>
      <form onSubmit={submit}>
        <label htmlFor="username">Username</label>
        <input
          id="username"
          name="username"
          autoComplete="username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          required
          maxLength={64}
          disabled={signIn.isPending}
        />
        <label htmlFor="password">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
          maxLength={1024}
          disabled={signIn.isPending}
        />
        {signIn.isError && (
          <p role="alert">
            {signIn.error instanceof ApiError && signIn.error.status === 401
              ? "Check your username and password."
              : "Couldn’t sign in. Try again."}
          </p>
        )}
        <button disabled={signIn.isPending} type="submit">
          {signIn.isPending ? "Signing in..." : "Sign in"}
        </button>
      </form>
    </section>
  );
}

const router = createAppRouter(App, {
  "/": TodayScreen,
  "/questions": QuestionsScreen,
  "/add": AddFoodScreen,
  "/chat": ChatScreen,
  "/pantry": PantryScreen,
  "/you": YouScreen,
  "/settings": SettingsScreen,
  "/restaurants": RestaurantsScreen,
  "/week": WeekScreen,
  "/recipes": RecipesScreen,
});
const container = document.getElementById("root");
if (!container) throw new Error("App root missing");
createRoot(container).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
