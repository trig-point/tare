import {
  ChevronLeft,
  ChevronRight,
  List,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiError } from "./api.ts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "./shared/ui/index.ts";
import {
  FINISH_PAGE,
  type GuidePage,
  pageTitle,
  restSeconds,
  restText,
} from "./workout-guide.ts";

const SETTLE_MS = 120;

const pageLeft = (pager: HTMLElement, index: number) =>
  ((pager.children[index] as HTMLElement | undefined)?.offsetLeft ?? 0) -
  ((pager.children[0] as HTMLElement | undefined)?.offsetLeft ?? 0);

export function turnTo(
  pager: HTMLElement | null,
  index: number,
  behavior: ScrollBehavior,
) {
  pager?.scrollTo({ left: pageLeft(pager, index), behavior });
}

export function GuidePager({
  pager,
  opening,
  scrolled,
  settle,
  children,
}: {
  pager: RefObject<HTMLDivElement | null>;
  opening: number;
  scrolled: () => void;
  settle: (index: number) => void;
  children: ReactNode;
}) {
  const [first] = useState(opening);
  // Set here: the dialog's portal renders nothing on its first commit.
  useLayoutEffect(() => {
    turnTo(pager.current, first, "auto");
  }, [pager, first]);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <div
      className="guide-pager"
      ref={pager}
      onScroll={() => {
        scrolled();
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          const node = pager.current;
          if (!node) return;
          const index = Array.from(node.children).findIndex(
            (_, page) => Math.abs(node.scrollLeft - pageLeft(node, page)) < 2,
          );
          if (index >= 0) settle(index);
        }, SETTLE_MS);
      }}
    >
      {children}
    </div>
  );
}

const ticking = new Set<() => void>();
let ticker: number | undefined;
const tick = () => {
  for (const listener of ticking) listener();
};
// One interval for every countdown, so the header and the gap turn over together.
function subscribeTick(listener: () => void) {
  if (!ticking.size) {
    ticker = window.setInterval(tick, 200);
    document.addEventListener("visibilitychange", tick);
  }
  ticking.add(listener);
  return () => {
    ticking.delete(listener);
    if (ticking.size) return;
    window.clearInterval(ticker);
    document.removeEventListener("visibilitychange", tick);
  };
}
const still = () => () => {};

/** Seconds left, or null without a rest. */
export function useRemaining(end: number | null) {
  const read = () => (end === null ? null : restSeconds(end, Date.now));
  return useSyncExternalStore(read() ? subscribeTick : still, read, read);
}

/** Vibrates once when a running rest ends on a visible page. */
function useRestBuzz(end: number | null, remaining: number | null) {
  const running = useRef<number | null>(null);
  useEffect(() => {
    if (remaining) running.current = end;
    else if (remaining === 0 && running.current === end) {
      running.current = null;
      if (document.visibilityState === "visible") navigator.vibrate?.(200);
    }
  }, [end, remaining]);
}

export function GuideHeader({
  title,
  name,
  week,
  pages,
  current,
  rest,
  restTotal,
  children,
}: {
  title: ReactNode;
  name: string;
  week: string | null;
  pages: GuidePage[];
  current: string;
  rest: number | null;
  restTotal: number | undefined;
  children?: ReactNode;
}) {
  const remaining = useRemaining(rest);
  useRestBuzz(rest, remaining);
  const done = remaining === 0;
  const share =
    remaining === null || restTotal === undefined
      ? 0
      : done
        ? 1
        : Math.min(1, remaining / restTotal);
  const clock =
    remaining === null ? null : done ? (
      <b className="guide-rested">Rest done</b>
    ) : (
      <>
        <span>Rest</span> <b>{restText(remaining)}</b>
      </>
    );
  const strip = (
    <div className="guide-strip" aria-hidden="true">
      {/* Finish has no sets, so its section would always look unfinished. */}
      {pages
        .filter((page) => page.key !== FINISH_PAGE)
        .map((page) => (
          <i
            key={page.key}
            data-current={page.key === current || undefined}
            style={
              {
                "--done": page.planned ? page.done / page.planned : 0,
                flexGrow: page.movements.length,
              } as CSSProperties
            }
          />
        ))}
    </div>
  );
  return (
    <header className="guide-top">
      {/* Keyed by the rest, so each one restarts the fill and its fade. */}
      <div
        key={rest}
        className="guide-bar"
        data-rest={remaining === null ? undefined : done ? "done" : "running"}
        style={{ "--share": share } as CSSProperties}
      >
        <div className="guide-layer">
          <div className="guide-who">
            {title}
            {week && <p>{week}</p>}
          </div>
          <div className="guide-clock" role="timer">
            {clock}
          </div>
          {strip}
        </div>
        {/* A second copy, cut off at the time left, so the text changes colour as the fill drains. */}
        <div className="guide-layer guide-lit" aria-hidden="true">
          <div className="guide-who">
            <span className="guide-session">{name}</span>
            {week && <p>{week}</p>}
          </div>
          <div className="guide-clock">{clock}</div>
          {strip}
        </div>
      </div>
      <div className="guide-status" tabIndex={-1}>
        {children}
      </div>
    </header>
  );
}

/** The failed Discard and proposal decision, shown in the header so no page turn hides them. */
export function GuideFailures({
  discard,
  decide,
}: {
  discard: boolean;
  decide: Error | null;
}) {
  return (
    <>
      {discard && <p role="alert">Couldn’t discard workout</p>}
      {decide && (
        <p role="alert">
          {decide instanceof ApiError && decide.code === "proposal_stale"
            ? "Plan changed"
            : "Proposal not saved"}
        </p>
      )}
    </>
  );
}

export function GuideNav({
  pages,
  index,
  turn,
  children,
}: {
  pages: GuidePage[];
  index: number;
  turn: (index: number) => void;
  children: ReactNode;
}) {
  const before = pages[index - 1];
  const after = pages[index + 1];
  return (
    <nav className="guide-nav" aria-label="Move between exercises">
      <button
        type="button"
        className="guide-turn"
        disabled={!before}
        onClick={() => turn(index - 1)}
      >
        <ChevronLeft aria-hidden="true" />
        {before && (
          <span>
            <small>Back</small>
            {pageTitle(before)}
          </span>
        )}
      </button>
      {children}
      <button
        type="button"
        className="guide-turn guide-forward"
        data-finish={after?.key === FINISH_PAGE || undefined}
        disabled={!after}
        onClick={() => turn(index + 1)}
      >
        {after && (
          <span>
            <small>Next</small>
            {pageTitle(after)}
          </span>
        )}
        <ChevronRight aria-hidden="true" />
      </button>
    </nav>
  );
}

export function GuideListRows({
  pages,
  index,
  failed,
  choose,
}: {
  pages: GuidePage[];
  index: number;
  failed: string | null;
  choose: (index: number) => void;
}) {
  const last = pages.length - 1;
  return (
    <>
      <ol>
        {pages.slice(0, last).map((page, position) => (
          <li key={page.key}>
            <button
              type="button"
              className="guide-jump"
              data-complete={page.done === page.planned || undefined}
              aria-current={position === index ? "true" : undefined}
              onClick={() => choose(position)}
            >
              <span>
                <b>{pageTitle(page)}</b>
                <small>
                  {page.movements
                    .map(({ movement }) =>
                      [`${movement.sets} × ${movement.reps}`, movement.load]
                        .filter(Boolean)
                        .join(" · "),
                    )
                    .join(", ")}
                </small>
              </span>
              {page.key === failed && (
                <TriangleAlert role="img" aria-label="Not saved" />
              )}
              <em>
                {page.done}/{page.planned}
              </em>
            </button>
          </li>
        ))}
      </ol>
      <div className="guide-ends">
        <Button variant="outline" onClick={() => choose(last)}>
          Discard
        </Button>
        <Button variant="outline" onClick={() => choose(last)}>
          Finish
        </Button>
      </div>
    </>
  );
}

export function GuideList({
  pages,
  index,
  failed,
  choose,
}: {
  pages: GuidePage[];
  index: number;
  failed: string | null;
  choose: (index: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const chosen = useRef<number | null>(null);
  const exercises = pages.length - 1;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) chosen.current = null;
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <button type="button" className="guide-where">
          <List aria-hidden="true" />
          <span className="sr-only">All exercises: </span>
          <span>
            {pages[index]?.key === FINISH_PAGE
              ? "Finish"
              : `${index + 1} of ${exercises}`}
          </span>
        </button>
      </DialogTrigger>
      <DialogContent
        className="guide-list guide-scope"
        aria-describedby={undefined}
        showCloseButton={false}
        // A chosen page takes the focus; a dismissed list gives it back to its button.
        // The jump waits for the close: until then the list holds focus.
        onCloseAutoFocus={(event) => {
          if (chosen.current === null) return;
          event.preventDefault();
          choose(chosen.current);
        }}
      >
        <div className="guide-list-head">
          <DialogTitle>Exercises</DialogTitle>
          <DialogClose asChild>
            <Button variant="ghost" size="icon" aria-label="Close">
              <X />
            </Button>
          </DialogClose>
        </div>
        <GuideListRows
          pages={pages}
          index={index}
          failed={failed}
          choose={(to) => {
            chosen.current = to;
            setOpen(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
