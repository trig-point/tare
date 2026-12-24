import { ChevronRight, ShieldAlert } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./shared/ui/index.ts";
import {
  type GuidePage,
  type GuideRow,
  guideRounds,
  guideTabs,
  lastSessions,
  neckLine,
  type PlannedMovement,
  restText,
  roundRest,
} from "./workout-guide.ts";
import { GuideSets, type GuideSetsProps } from "./workout-guide-sets.tsx";

/** One exercise page: picture, neck line, set rows, then the card's tabs. */
export function GuideCard({
  session,
  ...sets
}: { session: PlannedMovement[] } & Omit<GuideSetsProps, "rounds" | "pick">) {
  // Held here so the picture's marked half and the open row come from one reading.
  const [picked, setPicked] = useState<string | null>(null);
  const rounds = guideRounds(
    sets.page,
    sets.sets,
    picked,
    sets.failed?.kind === "done" ? sets.failed.row : null,
    sets.changes.open,
  );
  const movements = sets.page.movements.map(({ movement }) => movement);
  const tabs = guideTabs(session, movements);
  const [chosen, setChosen] = useState<string>();
  const safety = useRef<HTMLButtonElement>(null);
  const neck = neckLine(session, movements);
  // A line written as "headline: detail" shows in two weights.
  const [, headline, detail] = /^(.+?)[;:]\s+(.+)$/.exec(neck ?? "") ?? [];
  return (
    <>
      <GuidePicture page={sets.page} rounds={rounds} />
      {neck && (
        <button
          type="button"
          className="guide-neck"
          onClick={() => {
            setChosen("safety");
            if (safety.current) reveal(safety.current);
          }}
        >
          <ShieldAlert aria-hidden="true" />
          <span>
            <b>{headline ?? neck}</b>
            {detail && (
              <small>{detail.charAt(0).toUpperCase() + detail.slice(1)}</small>
            )}
          </span>
          <ChevronRight aria-hidden="true" />
        </button>
      )}
      <div className="guide-side">
        <GuideSets
          {...sets}
          rounds={rounds}
          pick={(row) => {
            // One row is open at a time; a change left this way keeps what was typed.
            sets.changes.leave();
            setPicked(row);
          }}
        />
        <LastSessions movements={movements} />
      </div>
      {tabs.length > 0 && (
        <Tabs
          className="guide-tabs"
          value={chosen ?? tabs[0]?.key}
          onValueChange={setChosen}
        >
          <TabsList aria-label="Guide">
            {tabs.map(({ key, label }) => (
              <TabsTrigger
                key={key}
                value={key}
                ref={key === "safety" ? safety : undefined}
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {/* All drawn in one place, so changing tabs never changes the page's height. */}
          <div className="guide-panels">
            {tabs.map(({ key, groups }) => (
              <TabsContent key={key} value={key} forceMount>
                {groups.map(({ name, lines }) => (
                  <div key={name}>
                    {movements.length > 1 && <h4>{name}</h4>}
                    <ul>
                      {lines.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </TabsContent>
            ))}
          </div>
        </Tabs>
      )}
    </>
  );
}

/** Shown only where the screen is wide enough to have room beside the picture. */
function LastSessions({ movements }: { movements: PlannedMovement[] }) {
  return lastSessions(movements).map(({ name, day, sets }) => (
    <section key={name} className="guide-before">
      <h4>
        Last session,{" "}
        {new Date(`${day}T12:00:00Z`).toLocaleDateString([], {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        })}
      </h4>
      <p>
        {movements.length > 1 && <span>{name}</span>}
        {sets.map((set, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a set is its place
          <b key={index}>{set}</b>
        ))}
      </p>
    </section>
  ));
}

/** Scrolls only the page, never the pager: the tabs' bottom comes into view, or their top if they are taller. */
function reveal(tab: HTMLElement) {
  tab.focus({ preventScroll: true });
  const page = tab.closest(".guide-page");
  const tabs = tab.closest(".guide-tabs");
  if (!page || !tabs) return;
  const view = page.getBoundingClientRect();
  const box = tabs.getBoundingClientRect();
  const top = Math.min(box.bottom - view.bottom, box.top - view.top);
  if (top > 0)
    page.scrollBy({
      top,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
}

export function GuidePicture({
  page,
  rounds,
}: {
  page: GuidePage;
  rounds: GuideRow[][];
}) {
  const several = page.movements.length > 1;
  const rows = rounds.flat();
  const open = rows.find((row) => row.state === "open");
  // A repeated exercise can have sets left with none ready yet.
  const at = open ?? rows.find((row) => !row.marked);
  const round = rounds[at?.setIndex ?? rounds.length - 1] ?? [];
  const kind = several ? "Round" : "Set";
  const count = at
    ? `${kind} ${at.setIndex + 1} of ${rounds.length}`
    : rounds.length === 1
      ? `${kind} done`
      : `All ${rounds.length} ${kind.toLowerCase()}s done`;
  const seconds = roundRest(round);
  const rest = seconds > 0 ? `Rest ${restText(seconds)}` : null;
  const after =
    round.length > 2 ? " after all" : round.length === 2 ? " after both" : "";
  return (
    <div className="guide-picture" data-several={several || undefined}>
      {several && (
        <p className="guide-count guide-round">
          <b>{count}</b>
          {rest && (
            <span>
              {rest}
              {after}
            </span>
          )}
        </p>
      )}
      {page.movements.map(({ movement, cardKey }) => {
        const next = several && open?.cardKey === cardKey;
        const rir = movement.rir && `RIR ${movement.rir}`;
        return (
          <div
            key={cardKey}
            className="guide-half"
            data-next={next || undefined}
          >
            <Pictures movement={movement} />
            <div className="guide-caption">
              {!several && (
                <p className="guide-count">
                  <b>{count}</b>
                  <span>{[rest, rir].filter(Boolean).join(" · ")}</span>
                </p>
              )}
              <h3 data-long={movement.name.length > 22 || undefined}>
                {movement.name}
              </h3>
              <p className="guide-dose">
                <span className="guide-figure">
                  {movement.sets} <i>×</i> {movement.reps}
                </span>
                {movement.load && <Load text={movement.load} />}
              </p>
              {several && rir && <p className="guide-small">{rir}</p>}
              {next && <span className="sr-only">Next set</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The number large and its unit small; a load with no number stays as words. */
export function Load({ text }: { text: string }) {
  const [, before, value, after] =
    /^(pin(?:ned)?\s*)?(\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?)(.*)$/i.exec(
      text.trim(),
    ) ?? [];
  if (!value)
    return <span className="guide-figure guide-dose-words">{text}</span>;
  return (
    <span className="guide-figure">
      {before && <small>{before}</small>}
      {value}
      {after && <small>{after}</small>}
    </span>
  );
}

/** Two positions crossfade in place of a clip. A picture that fails is dropped, leaving the dark panel. */
export function Pictures({
  movement,
  still = false,
}: {
  movement: PlannedMovement;
  /** The first position alone, as decoration beside the name. */
  still?: boolean;
}) {
  const [broken, setBroken] = useState<string[]>([]);
  const lines = useId();
  const urls = [...new Set(movement.card?.pictures)]
    .slice(0, still ? 1 : 2)
    .filter((url) => !broken.includes(url));
  return (
    <div className="guide-poses">
      {/* Turns a line drawing's dark strokes white on the dark backdrop. */}
      <svg width="0" height="0" aria-hidden="true">
        <filter id={lines} colorInterpolationFilters="sRGB">
          <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  -.36 -.36 -.36 1.06 0" />
        </filter>
      </svg>
      {urls.map((url, index) => {
        const drawing = /\.png(?:$|[?#])/i.test(url);
        return (
          <img
            key={url}
            src={url}
            alt={still ? "" : `${movement.name} reference ${index + 1}`}
            className={drawing ? "guide-drawing" : "guide-photo"}
            style={drawing ? { filter: `url(#${lines}) sepia(.3)` } : undefined}
            loading="lazy"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setBroken((failed) => [...failed, url])}
          />
        );
      })}
    </div>
  );
}
